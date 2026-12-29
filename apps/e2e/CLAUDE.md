# The drills

`stack` runs the whole system locally with a stand-in for OKX; `test [file]` runs the drills in a
browser, as root. `scripts/drills_for.ts` names those a change touches.

- An agent runs a drill only on a real need: something only it can show, that is likely to be broken.
  Then it runs the one file that shows it, and says why. CI runs them only on a pull request with the
  label `rehearsal`.
- All drills are done within two minutes, and no file takes more than 70 seconds on its own machine.
- A drill shows what only the whole in a browser can. What a test of the engine, the back end or a
  package can show goes there.
- A file that grows past that is cut up by subject, and the new one added to
  `.github/workflows/drills.yml` and `scripts/drills_for.ts`. Let time pass on the page's own clock where
  only the page looks at it.
- A new feature brings its drill, and a new file its line in `scripts/drills_for.ts`.
