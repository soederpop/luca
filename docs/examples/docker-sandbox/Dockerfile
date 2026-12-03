# Luca in a container: the release binary for Linux, no bun, no source.
#
# Build:  docker build -t luca-sandbox docs/examples/docker-sandbox
# Run:    see README.md in this folder.
FROM debian:bookworm-slim

# A release tag such as v3.31.0, or "latest". Pin the tag you tested.
# Needs v3.30.1 or later: older Linux binaries need bun to load tools.ts.
ARG LUCA_VERSION=latest
# Docker sets TARGETARCH to amd64 or arm64 for the platform you build for.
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

# A normal user, not root. Its home is the only place Luca writes
# (~/.luca: conversation history, caches). It is lost when the container stops.
RUN useradd --create-home --uid 10001 luca

# The project: the assistant and its provider config. Owned by root, so the
# luca user can read it but not change it.
COPY assistants /app/assistants
COPY ask.ts check-boundary.ts /app/
WORKDIR /app

USER luca
ENV LUCA_NO_SPLASH=1
ENTRYPOINT ["luca"]
