// A minimal TR-069 ACS for one router, used as a dynamic DNS client. The
// router's TR-069 client checks in (an Inform) at boot, on its periodic
// interval and when its WAN address changes. This Worker checks the ACS user
// name and password, points RECORD_NAME at the address the check-in came
// from, and ends the session.
//
// The SR808ac's TLS client sends no SNI, so it can't complete a handshake with
// Cloudflare. Its ACS URL is therefore http://, and the credentials cross the
// internet unencrypted.

// An Inform is a few kilobytes. Anything far larger is not the router.
const MAX_BODY_BYTES = 64 * 1024;

const IPV4 = /^(\d{1,3}\.){3}\d{1,3}$/;

const DEFAULT_API_BASE = "https://api.cloudflare.com/client/v4";

export default {
  async fetch(request, env) {
    const sourceIp = request.headers.get("CF-Connecting-IP");
    const auth = await checkBasicAuth(request, env);

    if (!auth.ok) {
      log({ event: "auth_failed", sourceIp, scheme: auth.scheme, user: auth.user });
      return new Response("Unauthorized", {
        status: 401,
        headers: { "WWW-Authenticate": 'Basic realm="acs"' },
      });
    }

    if (request.method !== "POST") {
      log({ event: "not_post", sourceIp, method: request.method });
      return new Response("Method Not Allowed", { status: 405 });
    }

    const length = Number(request.headers.get("Content-Length") ?? 0);
    if (length > MAX_BODY_BYTES) {
      log({ event: "too_large", sourceIp, length });
      return new Response("Payload Too Large", { status: 413 });
    }

    const body = await request.text();

    // An empty POST means the router has nothing more to send. A 204 ends the session.
    if (body.trim() === "") {
      return new Response(null, { status: 204 });
    }

    if (!/<(\w+:)?Inform>/.test(body)) {
      log({ event: "other_rpc", sourceIp, body: body.slice(0, 2000) });
      return new Response(null, { status: 204 });
    }

    const inform = parseInform(body);
    const dns = await updateRecord(env, sourceIp);
    log({ event: "inform", sourceIp, events: inform.events, dns });

    // The router gets its InformResponse even if the DNS update failed. A
    // failed session would only make it retry sooner, and the log has the error.
    return new Response(informResponse(inform.cwmpNamespace, inform.id), {
      headers: { "Content-Type": 'text/xml; charset="utf-8"' },
    });
  },
};

// Compares SHA-256 digests, so the comparison takes the same time for any input length.
async function checkBasicAuth(request, env) {
  const header = request.headers.get("Authorization") ?? "";
  const [scheme, encoded] = header.split(" ", 2);
  if (scheme !== "Basic" || !encoded || !env.ACS_USER || !env.ACS_PASSWORD) {
    return { ok: false, scheme: scheme || null, user: null };
  }

  let decoded;
  try {
    decoded = atob(encoded);
  } catch {
    return { ok: false, scheme, user: null };
  }
  const colon = decoded.indexOf(":");
  const user = decoded.slice(0, colon);
  const password = decoded.slice(colon + 1);

  const given = await digest(`${user}:${password}`);
  const expected = await digest(`${env.ACS_USER}:${env.ACS_PASSWORD}`);
  const ok = crypto.subtle.timingSafeEqual(given, expected);
  return { ok, scheme, user };
}

async function digest(text) {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
}

// Points the A record at `ip`. It reads the record first and writes only if
// the address differs, so a periodic check-in costs one API read.
async function updateRecord(env, ip) {
  const missing = ["CF_API_TOKEN", "ZONE_ID", "RECORD_NAME"].filter((name) => !env[name]);
  if (missing.length > 0) {
    return { status: "error", reason: `missing secrets: ${missing.join(", ")}` };
  }
  if (!IPV4.test(ip ?? "")) {
    return { status: "skipped", reason: "source address is not IPv4" };
  }

  const api = `${env.CF_API_BASE ?? DEFAULT_API_BASE}/zones/${env.ZONE_ID}/dns_records`;
  const headers = {
    Authorization: `Bearer ${env.CF_API_TOKEN}`,
    "Content-Type": "application/json",
  };

  try {
    const query = new URLSearchParams({ type: "A", name: env.RECORD_NAME });
    const found = await (await fetch(`${api}?${query}`, { headers })).json();
    if (!found.success) {
      return { status: "error", step: "read", errors: found.errors };
    }

    const record = found.result[0];
    if (!record) {
      return { status: "error", step: "read", reason: `no A record named ${env.RECORD_NAME}` };
    }
    if (record.content === ip) {
      return { status: "unchanged", ip };
    }

    const updated = await (
      await fetch(`${api}/${record.id}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ content: ip }),
      })
    ).json();
    if (!updated.success) {
      return { status: "error", step: "write", errors: updated.errors };
    }
    return { status: "updated", from: record.content, to: ip };
  } catch (error) {
    return { status: "error", reason: String(error) };
  }
}

function parseInform(body) {
  const cwmpNamespace =
    body.match(/"(urn:dslforum-org:cwmp-1-\d)"/)?.[1] ?? "urn:dslforum-org:cwmp-1-0";
  const id = body.match(/<(?:\w+:)?ID[^>]*>([^<]*)<\/(?:\w+:)?ID>/)?.[1] ?? "";
  const events = [...body.matchAll(/<EventCode>([^<]*)<\/EventCode>/g)].map((m) => m[1]);
  return { cwmpNamespace, id, events };
}

function informResponse(cwmpNamespace, id) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<soap-env:Envelope xmlns:soap-env="http://schemas.xmlsoap.org/soap/envelope/" xmlns:cwmp="${cwmpNamespace}">
<soap-env:Header><cwmp:ID soap-env:mustUnderstand="1">${escapeXml(id)}</cwmp:ID></soap-env:Header>
<soap-env:Body><cwmp:InformResponse><MaxEnvelopes>1</MaxEnvelopes></cwmp:InformResponse></soap-env:Body>
</soap-env:Envelope>`;
}

function escapeXml(text) {
  return text.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

function log(fields) {
  console.log(JSON.stringify(fields));
}
