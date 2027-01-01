# Deploying Socrates on Megatron

Socrates runs in k3s on Megatron as a hand-reviewed namespace, set up the same way as Sprawl.

| | Address | Who can reach it | Auth |
|---|---|---|---|
| UI + API | `https://socrates.<tailnet>.ts.net` | your devices on the tailnet (`tailscale serve`, tailnet policy grant) | password + authenticator code |
| MCP | `https://socrates-mcp.karthiksurkanti.in/mcp` | the internet, through the Cloudflare tunnel, **only** `/mcp` and `/.well-known/oauth-protected-resource[/mcp]` | Orbit Identity OAuth, owner only |
| Shared tests | `https://tests.karthiksurkanti.in/t/<token>` | the internet, through the Cloudflare tunnel, **only** `/t/…`, `/assets/…`, `/icon.svg` and `/api/shared/…` | per test: the link, its test name and its password, all three |

The UI and MCP are separate listeners in one process (`:8080` and `:8081`). Shared tests are a pod of their own (`socrates-share`, `:8082`) that has neither. The public ones answer 404 to everything except their own paths, so even a wrong tunnel rule can't expose the UI.

## Security model

- **Pod:** Pod Security `restricted`, read-only root filesystem, no capabilities, non-root `1654`, no service-account token, default-deny NetworkPolicy, **no egress at all**. The embedding model is inside the image and Identity's public keys are a mounted ConfigMap, so the pod never needs the network.
- **UI listener:** exact Host allow-list; HTTPS required, seen through `X-Forwarded-Proto` only from the node (`10.42.0.1`); owner session cookie (`__Host-`, HttpOnly, Secure, SameSite=Strict, 30 min idle, 12 h max, in memory so a restart signs you out); login throttled to 5 failures per 15 min, TOTP codes single-use. Writes need a JSON body (forces a CORS preflight), a matching `Origin` and no cross-site fetch metadata.
- **MCP listener:** RFC 9068 access tokens (`typ: at+jwt`), ES256 only, exact issuer and audience, `exp` required, 60 s skew, owner `sub` only, no client-credentials tokens. Scopes: `socrates.read` for the read tools, `socrates.write` for every tool that changes something; tools outside the token's scopes are not even listed. Browser `Origin` must be `https://claude.ai` (or absent). 1 MiB body limit, 90 requests per minute.
- **Shared tests, kept apart:** the public pod mounts one small volume with the shared tests and people's answers. It has no library, Secret, ConfigMap, owner login or egress, its root filesystem is read-only, and it can't reach the main pod. The process refuses to start with any of the owner's settings, or outside Node's permission model (no child processes, workers or addons). That model doesn't cover `node:sqlite`, so the container is the real boundary. Its database connection may only read tests and write runs. The main pod opens the same file distrustfully: no links, triggers or views, `trusted_schema` off, defensive mode.
- **If the public pod were broken into anyway:** the attacker could read and change the shared tests (right answers included) and people's names, answers and scores, and take the sharing page down. They could also write to that one volume: local-path volumes have no size limit, so they could fill the node's disk. They would not have the library, your login, any key, or a network connection to anything else.
- **Getting into a shared test:** the link (144 random bits), the test name and a password made by the server (59 random bits, stored only as a scrypt hash, shown once). A wrong link, name or password, and a draft, all give the same answer after the same work, and the page looks the same for every link. 15 wrong tries per visitor and test in 15 minutes, 200 per test in an hour. Agents can only prepare drafts: the owner opens a test in the app, which is what makes its password, and agents never see it.
- **Taking a shared test:** no cookie or token of the owner's means anything there, and every call can only reach the frozen copy of the test it names. Right answers never leave the server before submitting, and anything whose order would give them away is scrambled per person. The server keeps the time and the marks. A run is opened by a key only that browser has (stored as a hash). Question types that would run a stranger's code or SQL are refused. Images are copies kept with the test, at addresses only people who got in are given. 256 KiB body limit; limits per visitor (`CF-Connecting-IP`, believed only from the trusted proxy), per attempt and per test (500 attempts); strict CSP, `noindex`. Tests expire (30 days unless changed) and can be closed or deleted at any time. Takers' names and answers are stored until the owner deletes them.
- **Text from others:** questions written by agents and names typed by strangers are escaped before they are shown, and the app's Content-Security-Policy allows no inline scripts.
- **Code runner:** submitted JavaScript runs in a separate Node process with the permission model on and nothing granted (no files, child processes or workers), an empty environment, a 64 MB heap and a 5 s kill. Node before v25 doesn't restrict network access through the permission model; the pod's empty egress policy covers that.

## What you need

- A PC with Docker, for building the image.
- SSH to Megatron with `sudo`; `kubectl` there.
- Access to the Tailscale admin console (policy file).
- A restic backend (Backblaze B2 or S3) for off-node backups.

## 1. Build and import the image

On the PC, in the repository:

```bash
docker build --platform linux/amd64 -t ghcr.io/kar6677thik/socrates:candidate .
docker save ghcr.io/kar6677thik/socrates:candidate -o socrates.tar
scp socrates.tar deploy/import-image.sh megatron:/tmp/
```

The build runs the typecheck and the full test suite and fails if they fail.

On Megatron:

```bash
sudo sh /tmp/import-image.sh ghcr.io/kar6677thik/socrates /tmp/socrates.tar   # prints the digest (hex)
rm /tmp/socrates.tar
```

No registry credentials are ever stored in the cluster. Pushing to private GHCR is optional, for provenance only.

## 2. Secrets and the key set

Owner login: use a password **separate from Orbit's and Sprawl's**. On the PC:

```bash
node --no-warnings scripts/credentials.ts ./.owner     # asks for the password; prints the authenticator secret
```

Add the printed `otpauth://` line (or the secret) to your authenticator app. `orbit-cloud`'s `Orbit.Credentials` writes the same formats if you prefer it. Copy the two files to Megatron and create the Secret, then delete the local copies:

```bash
kubectl create namespace socrates      # step 3's apply adds the Pod Security labels
kubectl -n socrates create secret generic socrates-owner --from-file=verifier=./.owner/verifier --from-file=totp=./.owner/totp
shred -u ./.owner/verifier ./.owner/totp
```

Orbit Identity's public keys:

```bash
curl -fsS https://auth.karthiksurkanti.in/.well-known/jwks -o jwks.json
kubectl -n socrates create configmap socrates-jwks --from-file=jwks.json
```

Socrates refuses to start if the file has no P-256 key or contains a private key.

## 3. Apply

```bash
kubectl get svc -A -o wide | grep '10.43.0.1'         # 10.43.0.105 and 10.43.0.110 must be free
TAILNET=$(tailscale status --json | sed -n 's/^ *"MagicDNSSuffix": "\([^.]*\)\..*/\1/p' | head -n1)
sed "s/IMAGE_DIGEST/<digest from step 1>/; s/TAILNET_NAME/${TAILNET:?}/" deploy/socrates.yaml > /tmp/socrates.yaml
grep -nE 'IMAGE_DIGEST|TAILNET_NAME' /tmp/socrates.yaml   # must print nothing
kubectl apply --dry-run=server -f /tmp/socrates.yaml
kubectl apply -f /tmp/socrates.yaml
kubectl -n socrates rollout status deploy/socrates
kubectl -n socrates rollout status deploy/socrates-share
```

## 4. Tailnet access (UI)

1. Tailscale admin console → Access controls, next to `svc:sprawl`, without touching anything else:
   - in `grants`: `{ "src": ["<your login>"], "dst": ["svc:socrates"], "ip": ["tcp:443"] }`
   - in `autoApprovers.services`: `"svc:socrates": ["tag:megatron"]`
2. On Megatron:
   ```bash
   sudo tailscale serve --service=svc:socrates --https=443 http://10.43.0.105:8080
   tailscale funnel status        # socrates must NOT be listed
   ```
3. Open `https://socrates.<tailnet>.ts.net` and sign in.

Never use `tailscale funnel` for Socrates.

## 5. Public MCP (Orbit Identity)

Done in the Orbit Cloud thread, with your OK, in this order:

1. **Identity resource** (`deploy/identity/identity.yaml` in orbit-cloud), then release Identity:
   ```yaml
   - { name: Identity__Resources__2__Uri, value: "https://socrates-mcp.karthiksurkanti.in/mcp" }
   - { name: Identity__Resources__2__Name, value: "Socrates" }
   - { name: Identity__Resources__2__Scopes__0, value: socrates.read }
   - { name: Identity__Resources__2__Scopes__1, value: socrates.write }
   ```
   No `socrates.admin`: no Socrates tool hard-deletes anything (archiving is a status change), and most agent changes can be reverted from Agent activity.
2. **Tunnel route** in Megatron's `~/.cloudflared/config.yml`, above the catch-all:
   ```yaml
   - hostname: socrates-mcp.karthiksurkanti.in
     path: ^/(mcp|\.well-known/oauth-protected-resource(/mcp)?)$
     service: http://10.43.0.105:8081
   - hostname: socrates-mcp.karthiksurkanti.in
     service: http_status:404
   ```
   then `cloudflared tunnel route dns main socrates-mcp.karthiksurkanti.in` and restart `cloudflared-main-slate-web.service`. Also add the `deploy/routes.json` entry and the uptime probe on the protected-resource URL.
3. **Connect:** in Claude, Settings → Connectors → Add custom connector → `https://socrates-mcp.karthiksurkanti.in/mcp`. Sign in and consent on `auth.<tailnet>.ts.net` from a tailnet device. Check that the consent screen offers only `socrates.*`, and that revoking in Orbit → Identity cuts access.

### Shared tests

Optional. Without `SOCRATES_SHARE_ORIGIN` the Share button says sharing is not set up. To turn it on, apply `deploy/socrates.yaml` (the `socrates-share` Deployment, volume, Service and NetworkPolicy), then add the tunnel route above the catch-all:

```yaml
- hostname: tests.karthiksurkanti.in
  path: ^/(t/[\w-]+|assets/[\w.-]+|icon\.svg|api/shared/.+)$
  service: http://10.43.0.110:8082
- hostname: tests.karthiksurkanti.in
  service: http_status:404
```

then `cloudflared tunnel route dns main tests.karthiksurkanti.in` and restart the tunnel service; add the `deploy/routes.json` entry too. Don't put a Cloudflare challenge or cache rule on `/api/shared/`.

To switch sharing off at once: `kubectl -n socrates scale deploy/socrates-share --replicas=0`. Every link stops, nothing is deleted, and the rest of Socrates is not affected.

## 6. Backups

The app writes a verified copy (`VACUUM INTO` + `PRAGMA integrity_check`) to `/data/backups` once a day, shortly after 00:00 UTC, keeps 14, and records the result in `backup-status.json`. Settings → Data → *Back up now* makes one on demand. The shared tests are copied to `share-<date>.db` in the same place (the newest 3 are kept).

Off-node: create the restic Secret, then apply the CronJob (02:30 UTC daily):

```bash
kubectl -n socrates create secret generic socrates-backup \
  --from-literal=RESTIC_REPOSITORY='s3:https://<endpoint>/<bucket>/socrates' \
  --from-literal=RESTIC_PASSWORD='<long random; keep it in your password manager>' \
  --from-literal=AWS_ACCESS_KEY_ID='…' --from-literal=AWS_SECRET_ACCESS_KEY='…'
kubectl apply -f deploy/backup.yaml
kubectl -n socrates create job --from=cronjob/socrates-backup socrates-backup-first
kubectl -n socrates logs -f job/socrates-backup-first
```

It ships `/data/backups` and `/data/media` (not the model). Orbit's *Jobs & backups* page tracks it through the `app.kubernetes.io/component: backup` label.

### Restore

Test this once before relying on it. Steps are at the top of `deploy/restore.yaml`: scale to zero, run the job, scale back. The current database is moved to `/data/pre-restore/`, never deleted.

The shared tests are separate and the job leaves them alone. To bring them back, scale `socrates` and `socrates-share` to zero and, as root on the node, replace `share.db` in the `socrates-share` volume with a `share-<date>.db` copy (remove the old `-wal` and `-shm` files, and give it to `1654:1654`).

An older image refuses a `share.db` that a newer one has migrated. The migration to version 2 (adaptive tests) only adds columns and an index, so to go back to an image from before it, scale both deployments to zero, run `PRAGMA user_version = 1;` on `share.db` and start the old image. Adaptive tests then look like ordinary ones to it, so close them first. Shared tests made before are not affected.

## 7. Checks after install

- From your laptop: the UI without a session shows the sign-in screen; `curl https://socrates.<tailnet>.ts.net/api/home` returns 401.
- A different Host is refused: `curl -k -H 'Host: x' https://socrates.<tailnet>.ts.net/api/home` → 403.
- `kubectl auth can-i --list --as=system:serviceaccount:socrates:socrates -n socrates` shows nothing beyond the defaults.
- No egress from the pod: `kubectl -n socrates exec deploy/socrates -- node -e "fetch('https://example.com').then(()=>console.log('OPEN'),()=>console.log('blocked'))"` prints `blocked`.
- After step 5: `curl -s https://socrates-mcp.karthiksurkanti.in/.well-known/oauth-protected-resource` shows the metadata, `curl -si https://socrates-mcp.karthiksurkanti.in/mcp` returns 401 with `WWW-Authenticate`, and `https://socrates-mcp.karthiksurkanti.in/` returns 404.

- Shared tests: `https://tests.karthiksurkanti.in/`, `/api/home`, `/mcp` and `/library` all return 404; a made-up `/t/aaaaaaaaaaaaaaaaaaaaaaaa` and a real link show the same form; a wrong password is refused; the right one opens the test on a phone that is off the tailnet.
- The public pod is alone: `kubectl -n socrates exec deploy/socrates-share -- node -e "const f=require('fs');console.log(f.existsSync('/data/socrates.db'),f.existsSync('/run/socrates'));for(const u of ['http://10.43.0.105:8080/health/live','https://example.com'])fetch(u,{signal:AbortSignal.timeout(4000)}).then(()=>console.log('OPEN',u),()=>console.log('blocked',u))"` prints `false false` and `blocked` twice.

## Updating

Build, import and apply with the new digest (steps 1 and 3). `Recreate` stops the old pod before the new one opens the database; schema upgrades take a backup first.

## Rotating Identity's signing key

1. Add the new key to Identity as a secondary key (it's published, but doesn't sign yet).
2. Refresh the ConfigMap and restart Socrates:
   ```bash
   curl -fsS https://auth.karthiksurkanti.in/.well-known/jwks -o jwks.json
   kubectl -n socrates create configmap socrates-jwks --from-file=jwks.json --dry-run=client -o yaml | kubectl apply -f -
   kubectl -n socrates rollout restart deploy/socrates
   ```
3. Only then make the new key the signer in Identity.

## Environment reference

| Variable | Meaning |
|---|---|
| `SOCRATES_PUBLIC_ORIGIN` | UI origin. Turns on deployed mode: login required, HTTPS required, no local-token MCP. |
| `SOCRATES_ALLOWED_HOSTS` | Extra exact Host values for the UI (comma-separated). localhost is always allowed (probes). |
| `SOCRATES_TRUSTED_PROXY` | Addresses whose `X-Forwarded-Proto` is believed. |
| `SOCRATES_MCP_TRUSTED_PROXY` | MCP listener only: IPs or CIDRs whose `X-Forwarded-Proto` is believed (defaults to `SOCRATES_TRUSTED_PROXY`). Used for Orbit Hub's in-cluster calls; pair a CIDR with a NetworkPolicy that admits only the Hub. |
| `SOCRATES_CREDENTIAL_FILE`, `SOCRATES_TOTP_FILE` | Owner login files. |
| `SOCRATES_MCP_PORT`, `SOCRATES_MCP_PUBLIC_ORIGIN`, `SOCRATES_MCP_ALLOWED_ORIGINS` | The OAuth MCP listener. |
| `SOCRATES_OAUTH_ISSUER`, `SOCRATES_OAUTH_RESOURCE`, `SOCRATES_OAUTH_ALLOWED_SUBJECTS`, `SOCRATES_OAUTH_JWKS_FILE` | Token checks. `SOCRATES_OAUTH_ALLOWED_CLIENTS` optionally limits client ids. |
| `SOCRATES_SHARE_ORIGIN` | The public address of shared tests, for both pods. Unset: sharing is off. |
| `SOCRATES_SHARE_PORT` | The port of the share server (`src/server/share-main.ts`). Locally, set it for both processes instead of the origin; links then use `http://localhost:<port>`. |
| `SOCRATES_SHARE_DIR` | Where the shared tests' database is (default: `share/` in the data directory). Required for the share server when it is public. |
| `SOCRATES_REWARDS_URL`, `SOCRATES_REWARDS_KEY_FILE` | Hey Ann's reward intake and Socrates' signing key (PKCS#8 P-256). Unset: rewards stay in the outbox. See `docs/REWARDS.md`. |
| `SOCRATES_DATA`, `SOCRATES_MODELS`, `SOCRATES_MODELS_OFFLINE` | Data directory; model directory; `1` = never download the model. |
| `SOCRATES_URL` | Origin for the openable links in MCP results and study tasks (defaults to `SOCRATES_PUBLIC_ORIGIN`). |
| `TZ` | The owner's time zone. The study day rolls over at 04:00 in it; without it the pod uses UTC. |

Startup refuses incomplete or unsafe combinations (for example a deployed origin without the login files, a non-https origin, or OAuth without the owner subject).
