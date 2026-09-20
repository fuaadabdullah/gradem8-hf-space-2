# Hugging Face Space deployment

The repository ships two deployment targets from one codebase:

| Target | Build | Notes |
|---|---|---|
| Vercel | `pnpm build` (`vercel.json`) | Unchanged. `next.config.mjs` keeps the default output. |
| Hugging Face Space | `Dockerfile` | Docker SDK Space, `BUILD_TARGET=space` enables `output: "standalone"`. |

`next.config.mjs` only switches to the traced standalone bundle when `BUILD_TARGET=space`,
which the `Dockerfile` sets for itself. Vercel and CI builds never see it.

## What the Space needs

| Item | Value |
|---|---|
| SDK | `docker` (`README.md` frontmatter) |
| `app_port` | `7860`, matching `ENV PORT` and `EXPOSE` in the `Dockerfile` |
| Container user | UID 1000 (`USER user`), as Spaces requires |
| Hardware | `cpu-basic` is sufficient; the app calls the hosted Inference Providers router |
| Secret | `HUGGINGFACE_API_TOKEN` — otherwise `POST /api/grade` stays in demo mode |
| Variable | `HUGGINGFACE_MODEL_DEFAULT`, `GRADING_RATE_LIMIT_PER_MINUTE` (optional) |

`tests/space-deployment.test.ts` asserts the port pairing, the non-root user, the
`HOSTNAME=0.0.0.0` bind, the standalone copy paths and the `.dockerignore` exclusions, so
these cannot drift silently.

## 1. Authenticate

```bash
hf auth login          # or: export HF_TOKEN=hf_...
hf auth whoami         # must print your Hub account
```

All remote commands below fail with `401` until this succeeds.

## 2. Create the Space (only if it does not exist yet)

```bash
hf repos create <namespace>/gradem8 --type space --sdk docker --flavor cpu-basic
hf spaces info <namespace>/gradem8 --expand sdk,runtime
```

## 3. Set the provider secret

Prefer `--secrets NAME` (reads the value from your environment) over `--secrets NAME=value`,
which writes the token to your shell history:

```bash
# Gives the container a secret named HUGGINGFACE_API_TOKEN without echoing it.
HUGGINGFACE_API_TOKEN=$(hf auth token) hf spaces secrets add <namespace>/gradem8 --secrets HUGGINGFACE_API_TOKEN
```

Optional non-secret configuration:

```bash
hf spaces variables add <namespace>/gradem8 --env HUGGINGFACE_MODEL_DEFAULT=meta-llama/Llama-3.1-8B-Instruct
hf spaces variables add <namespace>/gradem8 --env GRADING_RATE_LIMIT_PER_MINUTE=60
```

`hf spaces secrets list <namespace>/gradem8` shows secret names only; values are write-only.

## 4. Push the code

```bash
# Uploads the tracked tree as one commit. `--delete` is omitted on purpose: it would also
# remove the Space's own .git directory. Delete stale paths explicitly instead.
hf upload <namespace>/gradem8 . . --type space --commit-message "Deploy GradeM8 Docker Space"

# Or push a specific git revision with the Space remote:
git remote add space https://huggingface.co/spaces/<namespace>/gradem8
git push space main
```

The Space rebuilds on every push. Local `.env.local`, `.next`, `node_modules` and `.git`
stay out of the image through `.dockerignore`.

## 5. Watch the build and confirm it is live

```bash
hf spaces wait <namespace>/gradem8 --timeout 20m
hf spaces info <namespace>/gradem8 --expand runtime
hf spaces logs <namespace>/gradem8        # build logs
```

## 6. Verify the deployed app

`GET /` renders the workspace and `POST /api/grade` is a multipart form, so a JSON body is
rejected with `INVALID_FORM` by design:

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://<namespace>-gradem8.hf.space/

curl -s -X POST https://<namespace>-gradem8.hf.space/api/grade \
  -F 'rubric=Thesis: 4 points
Evidence: 6 points' \
  -F 'essay=The essay argues a clear thesis and supports it with evidence.'
```

A `200` with one report and `"mode":"demo"` means the container is healthy but no token is
configured. Setting `HUGGINGFACE_API_TOKEN` switches the same request to `"mode":"model"`.

## Local image check

```bash
docker build -t gradem8-space .
docker run --rm -p 7860:7860 -e HUGGINGFACE_API_TOKEN=hf_xxx gradem8-space
```

On Windows, `next build` cannot create the standalone trace symlinks without Developer Mode
(`EPERM: operation not permitted, symlink`). Use Docker Desktop or WSL for the local image
build; the failure is a host permission limit, not a build error.

## Troubleshooting

| Symptom | Cause |
|---|---|
| Build passes, page never loads | `HOSTNAME`/`PORT` and `app_port` disagree; see the contract test |
| HTML renders, CSS/JS 404 | `.next/static` was not copied into the standalone tree |
| Reports always in demo mode | `HUGGINGFACE_API_TOKEN` secret missing or not named exactly |
| `INVALID_FORM` on a curl check | `/api/grade` is multipart; use `-F`, not a JSON body |
| `401` from any `hf` command | Not authenticated; run `hf auth login` |
