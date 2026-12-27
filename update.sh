#!/bin/sh
# Copies the built games from the falling-tower project next to this folder. Then commit and push to put them online.
set -eu
cd "$(dirname "$0")"
FROM="${1:-../falling-tower}/out"
sed 's|<head>|<head><script src="threads.js"></script>|' "$FROM/falling-tower.html" > falling-tower/index.html
grep -q 'src="threads.js"' falling-tower/index.html || { echo "FAIL: no <head> to add threads.js to"; exit 1; }
cp "$FROM/falling-tower-flat.html" falling-tower/2d/index.html
echo "ok: both games copied"
