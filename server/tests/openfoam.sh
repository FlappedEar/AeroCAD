# A stand-in for OpenFOAM's etc/bashrc in test_simulations.py. The case's own Allrun runs with it:
# every application takes a moment, simpleFoam writes one iteration after another.
[ -z "$WM_PROJECT_DIR" ] || true # the real one reads unset variables too: fatal under "set -u"
export WM_PROJECT_VERSION=v2506
WM_PROJECT_DIR=$(dirname "$(dirname "${BASH_SOURCE[0]}")")
export WM_PROJECT_DIR
mkdir -p "$WM_PROJECT_DIR/bin/tools"
cat > "$WM_PROJECT_DIR/bin/tools/RunFunctions" <<'RUN'
restore0Dir() { :; }
runParallel() { runApplication "$@"; }
runApplication() {
  echo "$1 $$" > "log.$1"
  echo "$1" >> applications
  if [ "$1" = checkMesh ]; then printf 'Mesh OK.\nEnd\n' >> log.checkMesh; fi
  [ "$1" = simpleFoam ] || return 0
  # Like the ranks of mpirun: another process group in the same session.
  perl -e 'setpgrp; exec "sleep", "300"' & echo $! > rank
  if [ -e "$WM_PROJECT_DIR/fail" ]; then echo "--> FOAM FATAL ERROR: diverged in $PWD" >> log.simpleFoam; return 1; fi
  mkdir -p postProcessing/forceCoeffs/0 postProcessing/forces/0
  echo "# Time Cd Cs Cl" > postProcessing/forceCoeffs/0/coefficient.dat
  echo "# Time total_x total_y total_z pressure_x viscous_x" > postProcessing/forces/0/force.dat
  # Match the generated case, including its projected area, even on a scan.
  loads=$(awk '/^aerocadRhoInf/ {rho=$2+0} /^aerocadUInf/ {u=$2+0} $1=="Aref" {a=$2+0}
    END {q=0.5*rho*u*u*a; printf "%.12g %.12g %.12g %.12g %.12g", q*0.8,q*0.01,q*0.1,q*0.7,q*0.1}' system/controlDict)
  i=1
  while [ $i -le 20 ] || [ -e "$WM_PROJECT_DIR/endless" ]; do
    echo "Time = $i" >> log.simpleFoam
    echo "$i 0.8 0.01 0.1" >> postProcessing/forceCoeffs/0/coefficient.dat
    echo "$i $loads" >> postProcessing/forces/0/force.dat
    i=$((i + 1)); sleep 0.05
  done
  echo End >> log.simpleFoam
}
RUN
