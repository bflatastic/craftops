# Image for isolated validation (build/test commands run against a task's worktree).
# UNTESTED: Docker is not installed on the host this was written on; it has never been built or run.
#
#   docker build -f infra/docker/worker.Dockerfile -t craftops-worker:latest infra/docker
#
# The worker starts it as: --user 1000:1000 --network none --cap-drop ALL -v <worktree>:/work -w /work IMAGE sh -lc <command>
# so there is no network at run time: whatever the validation commands need must be in the image or the worktree.
FROM node:24-bookworm-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates build-essential python3 \
 && rm -rf /var/lib/apt/lists/* \
 && corepack enable \
 # the mounted worktree belongs to the host user, not to uid 1000
 && git config --system --add safe.directory /work

# uid/gid 1000 in the node images
USER node
WORKDIR /work
