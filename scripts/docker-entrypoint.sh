#!/bin/sh
set -eu

mkdir -p /data /workspaces
chown orbit:orbit /data /workspaces

if [ -S /var/run/docker.sock ]; then
	docker_gid="$(stat -c '%g' /var/run/docker.sock)"
	if ! getent group "$docker_gid" >/dev/null 2>&1; then
		groupadd -g "$docker_gid" orbit-docker
	fi
	docker_group="$(getent group "$docker_gid" | cut -d: -f1)"
	usermod -aG "$docker_group" orbit
fi

exec gosu orbit "$@"
