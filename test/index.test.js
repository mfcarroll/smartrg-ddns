import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { timingSafeEqual } from "node:crypto";
import worker from "../src/index.js";

// Node's Web Crypto lacks Cloudflare's timingSafeEqual extension.
crypto.subtle.timingSafeEqual ??= (a, b) =>
  timingSafeEqual(Buffer.from(a), Buffer.from(b));

const ENV = {
  ACS_USER: "router",
  ACS_PASSWORD: "secret",
  CF_API_TOKEN: "token",
  ZONE_ID: "zone",
  RECORD_NAME: "home.example.com",
  CF_API_BASE: "https://api.test",
};

const INFORM = `<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/" xmlns:cwmp="urn:dslforum-org:cwmp-1-3">
<SOAP-ENV:Header><cwmp:ID SOAP-ENV:mustUnderstand="1">1234</cwmp:ID></SOAP-ENV:Header>
<SOAP-ENV:Body><cwmp:Inform><Event><EventStruct><EventCode>2 PERIODIC</EventCode></EventStruct></Event></cwmp:Inform></SOAP-ENV:Body>
</SOAP-ENV:Envelope>`;

// The fake Cloudflare API holds one A record and records every call.
let record;
let apiCalls;
let logs;

beforeEach(() => {
  record = { id: "r1", content: "192.0.2.1" };
  apiCalls = [];
  logs = [];
  console.log = (line) => logs.push(JSON.parse(line));
  globalThis.fetch = async (url, init = {}) => {
    apiCalls.push({ url: String(url), method: init.method ?? "GET" });
    if ((init.method ?? "GET") === "PATCH") {
      record.content = JSON.parse(init.body).content;
    }
    return Response.json({ success: true, result: init.method ? record : [record] });
  };
});

function checkIn({ body = INFORM, ip = "198.51.100.7", password = "secret", env = ENV } = {}) {
  const headers = { "CF-Connecting-IP": ip };
  if (password) {
    headers.Authorization = `Basic ${btoa(`router:${password}`)}`;
  }
  return worker.fetch(new Request("http://acs.test/", { method: "POST", headers, body }), env);
}

test("asks for credentials when the request has none", async () => {
  const response = await checkIn({ password: null });
  assert.equal(response.status, 401);
  assert.equal(response.headers.get("WWW-Authenticate"), 'Basic realm="acs"');
  assert.equal(apiCalls.length, 0);
});

test("refuses a wrong password", async () => {
  const response = await checkIn({ password: "wrong" });
  assert.equal(response.status, 401);
  assert.equal(apiCalls.length, 0);
});

test("moves the record to a new address and answers the Inform", async () => {
  const response = await checkIn();
  assert.equal(response.status, 200);

  const reply = await response.text();
  assert.match(reply, /xmlns:cwmp="urn:dslforum-org:cwmp-1-3"/);
  assert.match(reply, /<cwmp:ID [^>]*>1234<\/cwmp:ID>/);
  assert.match(reply, /<cwmp:InformResponse>/);

  assert.deepEqual(apiCalls.map((call) => call.method), ["GET", "PATCH"]);
  assert.match(apiCalls[0].url, /\/zones\/zone\/dns_records\?type=A&name=home\.example\.com$/);
  assert.equal(record.content, "198.51.100.7");
  assert.deepEqual(logs.at(-1).dns, { status: "updated", from: "192.0.2.1", to: "198.51.100.7" });
});

test("only reads the record when the address is unchanged", async () => {
  await checkIn({ ip: "192.0.2.1" });
  assert.deepEqual(apiCalls.map((call) => call.method), ["GET"]);
  assert.equal(logs.at(-1).dns.status, "unchanged");
});

test("skips an IPv6 source address", async () => {
  await checkIn({ ip: "2001:db8::1" });
  assert.equal(apiCalls.length, 0);
  assert.equal(logs.at(-1).dns.status, "skipped");
});

test("still answers the Inform when a secret is missing", async () => {
  const response = await checkIn({ env: { ...ENV, ZONE_ID: undefined } });
  assert.equal(response.status, 200);
  assert.equal(apiCalls.length, 0);
  assert.deepEqual(logs.at(-1).dns, { status: "error", reason: "missing secrets: ZONE_ID" });
});

test("ends the session on an empty POST", async () => {
  const response = await checkIn({ body: "" });
  assert.equal(response.status, 204);
});
