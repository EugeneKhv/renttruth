import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout } from "node:timers/promises";

const config = await readFile(new URL("../ops/nginx/renttruth.conf", import.meta.url), "utf8");
const nginx = process.env.RENTTRUTH_TEST_NGINX;

test("nginx auth policies separate mail, credentials, and account traffic", () => {
  for (const zone of ["rt_auth_mail", "rt_auth_credential", "rt_auth_account"]) {
    assert.match(config, new RegExp(`limit_req_zone \\$rt_client zone=${zone}:`));
    assert.match(config, new RegExp(`limit_req zone=${zone} burst=`));
  }
  assert.match(config, /proxy_set_header X-Forwarded-For \$remote_addr;/);
  assert.match(config, /proxy_set_header X-Real-IP \$remote_addr;/);
  assert.match(config, /limit_req_status 429;/);
  assert.doesNotMatch(config, /^\s*(set_real_ip_from|real_ip_header)\s/m);
});

test("nginx enforces the socket-IP limit and leaves other auth zones available", {
  skip: !nginx && "Set RENTTRUTH_TEST_NGINX and test TLS paths to exercise the nginx binary",
  timeout: 20_000,
}, async () => {
  const dir = await mkdtemp(join(tmpdir(), "renttruth-nginx-test-"));
  const backend = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(req.headers));
  });
  const portProbe = createServer();
  let child;
  let exit;
  let errors = "";
  try {
    backend.listen(0, "127.0.0.1");
    portProbe.listen(0, "127.0.0.1");
    await Promise.all([once(backend, "listening"), once(portProbe, "listening")]);
    const proxyPort = portProbe.address().port;
    await new Promise(resolve => portProbe.close(resolve));

    const cert = process.env.RENTTRUTH_TEST_NGINX_CERT.replaceAll("\\", "/");
    const key = process.env.RENTTRUTH_TEST_NGINX_KEY.replaceAll("\\", "/");
    const serverConfig = config.replace(/server \{\s+listen 80;[\s\S]*?\n\}\n/, "")
      .replace("access_log /var/log/nginx/renttruth.access.log rt_security;", "access_log off;")
      .replace("listen 443 ssl", `listen 127.0.0.1:${proxyPort} ssl`)
      .replaceAll("127.0.0.1:3000", `127.0.0.1:${backend.address().port}`)
      .replace("/etc/ssl/renttruth/fullchain.pem", `"${cert}"`)
      .replace("/etc/ssl/renttruth/privkey.pem", `"${key}"`);
    await mkdir(join(dir, "temp"));
    await writeFile(join(dir, "nginx.conf"), `
      daemon off;
      master_process off;
      error_log stderr;
      pid nginx.pid;
      events {}
      http { access_log off; ${serverConfig} }
    `);
    child = spawn(nginx, ["-p", dir.replaceAll("\\", "/") + "/", "-c", "nginx.conf", "-e", "stderr"], { windowsHide: true });
    child.stderr.on("data", chunk => { errors += chunk; });
    exit = once(child, "close");
    // Observe launch errors immediately and report them through the readiness check.
    exit.catch(() => {});

    const post = (path, index = 1) => new Promise((resolve, reject) => {
      const req = request({
        hostname: "127.0.0.1", port: proxyPort, path, method: "POST", rejectUnauthorized: false,
        headers: {
          Host: "renttruth.example", "X-Forwarded-For": `192.0.2.${index}`,
          "X-Real-IP": `198.51.100.${index}`, Forwarded: `for=192.0.2.${index}`,
        },
      }, async res => {
        try {
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          resolve({ status: res.statusCode, headers: res.statusCode === 200 ? JSON.parse(Buffer.concat(chunks)) : null });
        } catch (error) {
          reject(error);
        }
      });
      req.on("error", reject);
      req.setTimeout(2_000, () => req.destroy(new Error("nginx request timed out")));
      req.end();
    });

    let ready;
    for (let attempt = 0; attempt < 30 && !ready; attempt++) {
      ready = await post("/").catch(() => null);
      if (!ready) await setTimeout(100);
    }
    assert.equal(ready?.status, 200, errors);
    const responses = [];
    for (let index = 1; index <= 10; index++) {
      responses.push(await post("/api/auth/register", index));
    }
    assert.ok(responses.some(response => response.status === 429));
    assert.ok(responses.some(response => response.status === 200));
    for (const { headers } of responses.filter(response => response.status === 200)) {
      assert.equal(headers["x-forwarded-for"], "127.0.0.1");
      assert.equal(headers["x-real-ip"], "127.0.0.1");
      assert.equal(headers.forwarded, undefined);
    }
    assert.equal((await post("/api/auth/sign-in")).status, 200);
    assert.equal((await post("/api/auth/session-status")).status, 200);
  } finally {
    child?.kill();
    await exit?.catch(() => {});
    backend.closeAllConnections();
    await new Promise(resolve => backend.close(resolve));
    await rm(dir, { recursive: true, force: true });
  }
});
