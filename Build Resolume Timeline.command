#!/bin/bash
# Dvoklik v Finderju odpre Terminal in zgradi Resolume Timeline.app iz te mape
# (scripts/build-app.sh: predpogoji, npm ci, pomočnik LTC, electron-builder, namestitev).
# Prvič, ko je mapa prenesena z interneta, macOS morda opozori: desni klik > Open.

cd "$(dirname "$0")" || exit 1
# bash izrecno: izvršljivi bit na build-app.sh se pri prenosu ZIP lahko izgubi
bash scripts/build-app.sh "$@"
status=$?
echo
if [ "$status" -eq 0 ]; then
  echo "Finished."
else
  echo "The build stopped with an error (see the messages above)."
fi
# Okno ostane odprto, da je izpis mogoče prebrati
printf 'Press Enter to close this window. '
read -r _ 2>/dev/null </dev/tty || true
exit "$status"
