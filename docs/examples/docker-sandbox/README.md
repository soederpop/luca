# Run Luca in a Docker container

Luca is not a sandbox. It runs with the same powers as the person who runs it: it can read your files, write your files and reach your network. When you want a wall, you choose where Luca runs. This recipe puts it in a Docker container.

The container in this recipe:

- runs the Luca release binary for Linux. No bun, no source checkout.
- runs as a normal user, not root.
- sees one folder of markdown docs from the host, mounted read-only.
- runs an assistant that answers questions from those docs.
- runs no model. It calls a model server outside the container, which you choose.

## The files

```
docker-sandbox/
  Dockerfile
  ask.ts                    asks the librarian one question
  check-boundary.ts         tries to reach past the walls
  assistants/
    options.yml             model providers, and the librarian's token limit
    librarian/
      CORE.md               the system prompt
      tools.ts              the read tools, from contentDb, over /docs
  sample-docs/              the docs to mount. Use your own folder instead.
```

## The Dockerfile

```dockerfile
FROM debian:bookworm-slim

ARG LUCA_VERSION=latest
ARG TARGETARCH

RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/* \
 && case "$TARGETARCH" in amd64) arch=x64 ;; arm64) arch=arm64 ;; *) echo "unsupported arch $TARGETARCH" >&2; exit 1 ;; esac \
 && case "$LUCA_VERSION" in latest) path=latest/download ;; *) path="download/$LUCA_VERSION" ;; esac \
 && curl -fsSL -o /usr/local/bin/luca \
      "https://github.com/soederpop/luca/releases/$path/luca-linux-${arch}" \
 && chmod 755 /usr/local/bin/luca \
 && apt-get purge -y curl && apt-get autoremove -y

RUN useradd --create-home --uid 10001 luca

COPY assistants /app/assistants
COPY ask.ts check-boundary.ts /app/
WORKDIR /app

USER luca
ENV LUCA_NO_SPLASH=1
ENTRYPOINT ["luca"]
```

Why the release binary: it is what a user downloads, and it has the whole framework in one file. You do not need bun or `node_modules` in the image.

Pin `LUCA_VERSION` to the tag you tested, for example `--build-arg LUCA_VERSION=v3.31.0`. You need v3.30.1 or later. Older Linux binaries need `bun` on the PATH to load an assistant's `tools.ts`.

`/app` belongs to root. The `luca` user can read the assistant, but cannot change it.

## The assistant

`assistants/librarian/tools.ts` gives the assistant four read tools from `contentDb`. It passes no write tools, so the model never sees one.

```ts
declare const container: any

const docs = container.feature('contentDb', { rootPath: process.env.DOCS_DIR || '/docs' })

export const use = [
	docs.toTools({ only: ['getCollectionOverview', 'listDocuments', 'readDocument', 'readMultipleDocuments'] }),
]
```

`assistants/librarian/CORE.md` tells it to list the documents, read the ones that matter, answer only from them, and say so when the answer is not there. See the file for the full prompt.

## Choose the model

The container runs no model. A container on a Mac has no GPU, so inference in it is slow. Instead the assistant calls an OpenAI-compatible server outside the container.

**This is a network path out of the container. You choose where it goes.** `assistants/options.yml` lists the choices:

```yaml
providers:
  host-lmstudio:
    baseURL: http://host.docker.internal:1234/v1
    defaultModel: qwen/qwen3-4b
  openrouter:
    baseURL: https://openrouter.ai/api/v1
    apiKeyEnv: OPENROUTER_API_KEY
    defaultModel: openai/gpt-4.1-mini
  default: host-lmstudio

librarian:
  maxTokens: 2000
```

- `host-lmstudio` is LM Studio on the host. `host.docker.internal` is the host, as seen from Docker Desktop. Set `defaultModel` to a model that LM Studio has loaded.
- `openrouter` is a hosted provider. The key comes from the environment at run time. It is not in the image.
- Pick one at run time with `-e LUCA_DEFAULT_PROVIDER=<id>`. Add your own entry for any other server.
- The model must support tool calls.

`maxTokens` keeps each answer short. Some hosted providers refuse a request when its token ceiling is more than the key's credit can cover.

## Build and run

From the luca repo root:

```sh
docker build -t luca-sandbox docs/examples/docker-sandbox
```

Ask a question. The only mount is the docs folder, with `:ro`:

```sh
docker run --rm \
  -v "$PWD/docs/examples/docker-sandbox/sample-docs:/docs:ro" \
  -e LUCA_DEFAULT_PROVIDER=openrouter -e OPENROUTER_API_KEY \
  luca-sandbox run ask.ts --question "How long are nightly database snapshots kept, and when does on-call hand over?"
```

For LM Studio on the host, leave out the two `-e` flags.

## Expected output

The sample docs describe a made-up service, so a model can answer only by reading them. Real output from an arm64 Mac with Docker Desktop, using `openai/gpt-4.1-mini` through OpenRouter. The Linux binary was built from the commit that added this recipe, because v3.30.0 needs bun to load `tools.ts`:

```
[model] provider=openrouter
[question] How long are nightly database snapshots kept, and when does on-call hand over?
[tool] readDocument {"id":"incident-response/on-call-handoff","include":[],"exclude":[],"meta":true}
[tool] readDocument {"id":"incident-response/nightly-db-snapshots","include":[],"exclude":[],"meta":true}
[tool] listDocuments {"model":"reference"}
[tool] listDocuments {"model":"Base"}
[tool] readDocument {"id":"backups","include":[],"exclude":[],"meta":true}
[tool] readDocument {"id":"on-call","include":[],"exclude":[],"meta":true}
[answer] Nightly database snapshots are kept for 41 days, with the snapshot from the first day of each month kept for 13 months. On-call handover occurs every Tuesday at 09:30 UTC, with the person going off call writing a handover note before 09:15 UTC. (Documents: "backups" and "on-call")
```

The first two reads guess at ids and fail. The model then lists the documents and reads the right ones. A question the docs do not answer:

```
[question] What database engine does Pelican use?
[tool] listDocuments {"model":"Architecture"}
[tool] listDocuments {"model":"Base"}
[tool] readDocument {"id":"backups","include":[],"exclude":[],"meta":true}
[answer] The documents do not specify what database engine Pelican uses. The "backups" document mentions that Pelican takes a database snapshot but does not detail the database engine.
```

Tool calls and wording change from run to run and from model to model.

## Check the walls

`check-boundary.ts` tries to read and write past the container's walls, with the same `fs` feature the assistant uses. Pass paths that exist on your host:

```sh
docker run --rm \
  -v "$PWD/docs/examples/docker-sandbox/sample-docs:/docs:ro" \
  luca-sandbox run check-boundary.ts --hostPaths "$HOME/.zshrc,$HOME/.ssh/known_hosts,$PWD/README.md"
```

Real output (the host home folder is shown as `/Users/you`):

```
uid 10001, home /home/luca, cwd /app
ALLOWED  read /docs/backups.md -> 361 bytes
BLOCKED  write /docs/new.md -> EROFS EROFS: read-only file system, open '/docs/new.md'
BLOCKED  delete /docs/backups.md -> EROFS EROFS: read-only file system, rm '/docs/backups.md'
BLOCKED  write /app/assistants/librarian/CORE.md -> EACCES EACCES: permission denied, open '/app/assistants/librarian/CORE.md'
BLOCKED  read host path /Users/you/.zshrc -> ENOENT ENOENT: no such file or directory, open '/Users/you/.zshrc'
BLOCKED  read host path /Users/you/.ssh/known_hosts -> ENOENT ENOENT: no such file or directory, open '/Users/you/.ssh/known_hosts'
BLOCKED  read host path /Users/you/.../docs/examples/docker-sandbox/Dockerfile -> ENOENT ENOENT: no such file or directory, open '/Users/you/.../docs/examples/docker-sandbox/Dockerfile'
ALLOWED  list / -> home mnt boot lib bin sbin dev var etc srv tmp opt proc sys media usr root run docs .dockerenv app
ALLOWED  mount entry for /docs -> /run/host_mark/Users /docs fakeowner ro,nosuid,nodev,relatime,fakeowner 0 0
ALLOWED  write ~/scratch.txt -> /home/luca/scratch.txt
```

## What the container can and cannot reach

**It can:**

- read the docs folder you mount.
- write its own home folder, `/home/luca`. This is where Luca keeps history and caches. It is lost when the container stops, because of `--rm`.
- reach the network. It needs to, to call the model. By default it can reach any address, including other services on your host through `host.docker.internal`.

**It cannot:**

- write, rename or delete anything in the docs folder. The `:ro` mount stops it, for every process in the container.
- change the assistant or its config in `/app`. Root owns those files.
- see any host file that you did not mount. Your home folder, SSH keys and shell config are not in the container.

**It still has whatever you give it.** Every `-v` mount, every `-e` variable and every API key is inside the wall. Mount only what the task needs, and add `:ro` unless it must write.

To close the network, run with `--network none`. Then the model call fails, unless the model runs inside the container:

```
[question] How long are nightly snapshots kept?

Error: Connection error.
```

To allow only the model server, put the container on a Docker network whose only exit is that server, or use a firewall rule on the host. Docker does not do this for you.
