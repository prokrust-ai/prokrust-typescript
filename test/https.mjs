import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before } from "node:test";
import tls from "node:tls";

import { Client } from "@prokrust-ai/sdk";

export const dir = mkdtempSync(join(tmpdir(), "prokrust-node-"));
const originalRoots = tls.getCACertificates();
let identity;

before(() => {
  const key = join(dir, "key.pem");
  const cert = execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout",
      key,
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  tls.setDefaultCACertificates([cert]);
  identity = { cert, key: readFileSync(key) };
});

after(() => {
  tls.setDefaultCACertificates(originalRoots);
  rmSync(dir, { recursive: true, force: true });
});

export async function mock(
  t,
  replies,
  credentials = { ksaToken: () => "fake-ksa" },
) {
  const calls = [];
  const server = createServer(identity, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const reply = replies[calls.length];
    calls.push({
      url: req.url,
      method: req.method,
      headers: req.headers,
      body: Buffer.concat(chunks),
    });
    if (reply === null) return; // Deliberately stall until the caller aborts.
    if (typeof reply === "function") return reply(res);
    const [status, body] = reply ?? [
      500,
      { code: "internal", message: "Unexpected RPC" },
    ];
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Set-Cookie": "ignored=true",
      ...(status === 302 ? { Location: "/auth/login" } : {}),
    });
    res.end(JSON.stringify(body));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
    assert.equal(calls.length, replies.length, "unexpected RPC count");
  });
  const options = {
    origin: "https://127.0.0.1:" + server.address().port,
    namespace: "lab",
    timeoutMs: 3000,
    ...credentials,
  };
  const client = new Client(options);
  const check = (i, method, token = "fake-ksa") => {
    const request = calls[i];
    assert.equal(request.url, "/prokrust.api.v1alpha1." + method);
    assert.equal(request.method, "POST");
    assert.equal(request.headers["connect-protocol-version"], "1");
    const streaming = /\/(Watch|Stream|Download)/.test(method);
    assert.equal(
      request.headers["content-type"],
      streaming ? "application/connect+json" : "application/json",
    );
    assert.equal(request.headers.authorization, "Bearer " + token);
    assert.equal(request.headers.cookie, undefined);
    if (streaming) {
      assert.equal(request.body[0], 0);
      assert.equal(request.body.readUInt32BE(1), request.body.length - 5);
    }
    const body = JSON.parse(request.body.subarray(streaming ? 5 : 0));
    if (!method.startsWith("LicensingService/"))
      assert.equal(
        body.namespace ??
          body.scope?.namespace ??
          body.rootRef?.namespace ??
          body.ownerRef?.namespace,
        "lab",
      );
    return body;
  };
  return { client, options, calls, check };
}
