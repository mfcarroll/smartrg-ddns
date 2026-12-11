# smartrg-ddns

Dynamic DNS (DDNS) for the SmartRG SR808ac cable gateway, using the router's own TR-069 client and a free Cloudflare Worker. It was written for TekSavvy customers, whose SR808ac points its TR-069 client at TekSavvy. It should suit other SR808ac routers on the same firmware.

## Why

The SR808ac's DDNS page (Basic → DDNS) offers only DynDNS.org, which no longer has free accounts. The page has no field for another provider's server, and the router has no other DDNS setting.

The router does have a TR-069 (CWMP) client, on a page the menus don't link to. ISPs use TR-069 to manage routers remotely. The router checks in with a management server (an ACS) and signs in with a user name and password. This project is a tiny ACS that runs as a Cloudflare Worker. When the router checks in, the Worker points a DNS record at the address the check-in came from.

Nothing at home has to stay on, and the Worker fits in Cloudflare's free plan.

## How it works

1. The router's TR-069 client sends an Inform to the Worker at boot, once per Inform interval, and normally when its WAN address changes.
2. The Worker checks the ACS user name and password (HTTP Basic authentication).
3. The Worker reads your A record through the Cloudflare API. It changes the record only if the router's address differs.
4. The Worker answers with an InformResponse and ends the session. It never sends the router a command.

## Requirements

- A domain whose DNS is on Cloudflare. The free plan is enough.
- An A record for the hostname to update, such as `home.example.com`. Set it to DNS only (not proxied), so it resolves to your home address.
- Node.js, to run Wrangler (Cloudflare's CLI) through `npx`.
- The router's admin login.

## Setup

### 1. Create a Cloudflare API token

In the Cloudflare dashboard, open My Profile → API Tokens → Create Token, and use the **Edit zone DNS** template. Under Zone Resources, choose your domain only.

### 2. Deploy the Worker

```bash
git clone https://github.com/mfcarroll/smartrg-ddns.git
cd smartrg-ddns
npx wrangler login
npx wrangler deploy
```

Wrangler prints the Worker's URL, such as `https://smartrg-ddns.<your-subdomain>.workers.dev`.

### 3. Set the secrets

| Secret | Value |
|---|---|
| `ACS_USER` | A user name of your choice for the router |
| `ACS_PASSWORD` | A long random password that you use nowhere else |
| `CF_API_TOKEN` | The token from step 1 |
| `ZONE_ID` | Your domain's zone ID, from the API section of its Overview page in the dashboard |
| `RECORD_NAME` | The full hostname to update, such as `home.example.com` |

Each command asks for its value:

```bash
npx wrangler secret put ACS_USER
npx wrangler secret put ACS_PASSWORD
npx wrangler secret put CF_API_TOKEN
npx wrangler secret put ZONE_ID
npx wrangler secret put RECORD_NAME
```

All five are secrets rather than entries in `wrangler.jsonc`, so your settings stay out of the repository.

### 4. Point the router at the Worker

1. Open `http://192.168.0.1/SRGEng.asp` and log in.
2. Choose **TR69**.
3. Write down the current values, so you can put them back later. The page hides the ACS password, so you may not be able to restore that one.
4. Set these fields:

   | Field | Value |
   |---|---|
   | Periodic Inform | Enable |
   | Inform Interval | `3600` |
   | ACS URL | `http://smartrg-ddns.<your-subdomain>.workers.dev/` (http, not https: see [Limitations](#limitations-and-security)) |
   | ACS User Name | the value of `ACS_USER` |
   | ACS Password | the value of `ACS_PASSWORD` |

   Leave the Connection Request fields as they are. An ACS uses them to ask the router to check in early, and this Worker never does.
5. Click **Apply/Save**.

The router usually checks in within a few minutes, and at the latest after one Inform interval.

### 5. Check the log

```bash
npx wrangler tail
```

Each check-in writes a line like this:

```json
{"event":"inform","sourceIp":"198.51.100.7","events":["2 PERIODIC"],"dns":{"status":"unchanged","ip":"198.51.100.7"}}
```

Each session also writes one `auth_failed` line with `"scheme":null`. That line is normal: the router sends its credentials only after the Worker asks for them.

| `dns.status` | Meaning |
|---|---|
| `updated` | The record pointed elsewhere, and the Worker changed it |
| `unchanged` | The record already held the router's address |
| `skipped` | The check-in arrived over IPv6 |
| `error` | The update failed. `reason` or `errors` says why |

The same lines appear under Workers Logs in the dashboard.

## Limitations and security

### The router can't use HTTPS with Cloudflare

The SR808ac's TLS client sends no SNI (the hostname it is connecting to). Cloudflare chooses its certificate from the SNI, so the handshake fails on every plan and setting. The ACS URL therefore has to start with `http://`.

The TLS client also offers only RSA and DHE key exchange, with no ECDHE, and accepts only RSA certificates.

### The router doesn't check certificates

In testing, the router completed a TLS handshake with a self-signed certificate issued for an unrelated name. So HTTPS through another host, such as a relay on your own server, wouldn't stop an attacker who can intercept the traffic.

### What plain HTTP exposes

- **Your ACS credentials.** The user name and password cross the internet readable. Someone who can see that traffic could send a check-in of their own and point your hostname at their address. The router's next check-in puts it back.
- **Control of the router.** TR-069 lets the ACS send commands in its replies: change any setting, reboot, factory reset, or install firmware. Anyone who can intercept or redirect the router's check-ins can reply in the Worker's place and send those commands. That takes access to the network path between your home and Cloudflare, or control of the DNS answers your router receives. The router's original TekSavvy setting has the same exposure, because the router doesn't check that server's certificate either. To close it, see [Turning TR-069 off instead](#turning-tr-069-off-instead).

### Other limits

- IPv4 only. The Worker skips check-ins that arrive over IPv6.
- While the router points at the Worker, your ISP can't manage it remotely.
- Not tested: whether your ISP's provisioning restores its own ACS URL, for example after a reboot.
- If Cloudflare ever redirects `workers.dev` to HTTPS, check-ins will stop, and the log will go quiet.
- One Worker serves one router and one hostname.

## Turning TR-069 off instead

If you don't need DDNS, you can stop the router from contacting any ACS. Nobody can then answer its check-ins, so nobody can send it commands through TR-069.

1. On the TR69 page, set **ACS URL** to `http://127.0.0.1:9/`. Nothing listens on port 9 of the router, so each attempt fails at once and never leaves the router.
2. Click **Apply/Save**.

Don't use a spare private address, such as an unused one on your LAN. A device that later gets that address could answer as the ACS. Use an IP address rather than a hostname, so no DNS answer can redirect it.

On the tested router:

- The router accepted `http://127.0.0.1:9/` and kept it after the page reloaded.
- Pointed at a closed port, the router retried only that address, with gaps growing from 5 seconds to over 3 minutes. It never fell back to another ACS.
- Not tested: whether the setting survives a reboot, or whether the ISP's provisioning restores its own ACS URL.

What this setting leaves open:

- The router still listens on TCP port 30005, where an ACS asks it to check in early, and that port answers from the internet. A request there only makes the router try the dead address, but it is still an old HTTP server facing the internet.
- Cable modems normally get firmware through the cable operator's provisioning (DOCSIS), not TR-069, so this setting shouldn't block those updates. Not verified.

## Tested with

| | |
|---|---|
| Router | SmartRG SR808ac, hardware V1.0, firmware 1.0.0.16 |
| ISP | TekSavvy cable |
| TR-069 user agent | `SRG_TR69_CPE_0813.1` |
| Data model | TR-181 (`Device.`), CWMP 1.3 |

## Undo

1. On the TR69 page, put back the values you wrote down. On the tested TekSavvy router, the ACS URL was `https://acspurgatory.teksavvy.com` and the Inform interval was `82800`.
2. Delete the Worker with `npx wrangler delete`.

## Development

`npm test` runs the tests with Node's built-in test runner, against a fake Cloudflare API.

## License

[MIT](LICENSE)
