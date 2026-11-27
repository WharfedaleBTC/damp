#!/bin/sh
# Publishes one registry file into the registry volume by hand, without the registry service's
# checks (the console's Publish button goes through them):
#   docker/publish.sh <downloaded json> <path shown by the app>
# The path is deployments/<deployment id>.json or policies/<deployment id>/<script hash>.json; a
# deployment is also added to deployments/index.json. Used by `make publish`.
set -eu

file=$1
to=$2
compose="docker compose -f docker/compose.yml"

printf '%s' "$to" | grep -Eq '^(deployments/[0-9a-f]{64}|policies/[0-9a-f]{64}/[0-9a-f]{64})\.json$' || {
  echo "path must be deployments/<id>.json or policies/<id>/<script hash>.json" >&2
  exit 1
}
[ -f "$file" ] || { echo "no such file: $file" >&2; exit 1; }

dir=$(dirname "$to")
$compose exec -T damp-registry mkdir -p "/registry/$dir"
$compose exec -T damp-registry sh -c "cat > '/registry/$to.tmp' && mv '/registry/$to.tmp' '/registry/$to'" < "$file"

case "$to" in
deployments/*)
  id=$(basename "$to" .json)
  # index.json: a JSON array of deployment ids.
  $compose exec -T damp-registry sh -c "
    index=/registry/deployments/index.json
    [ -f \$index ] || echo '[]' > \$index
    grep -q '\"$id\"' \$index || {
      ids=\$(tr -d '[] \n' < \$index)
      if [ -n \"\$ids\" ]; then echo \"[\$ids,\\\"$id\\\"]\"; else echo \"[\\\"$id\\\"]\"; fi > \$index.tmp
      mv \$index.tmp \$index
    }"
  ;;
esac
echo "published /registry/$to"
