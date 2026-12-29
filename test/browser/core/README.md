# Browser checks for the app's core

Each script starts its own server from this checkout (demo mode, an empty data folder outside the repository, port
19705 unless `PORT` says otherwise) and drives a real Chromium against it. Build the front end first.

    cd web && npm run build && cd ..
    node test/browser/core/journeys.cjs   # the two end-to-end journeys: flow.cjs (29 steps) and new.cjs (24 steps)
    node test/browser/core/faults.cjs     # each fault a host can cause, at first load, at the gate, on an idle screen, during a save
    node test/browser/core/restart.cjs    # really stops the server, deletes its data, starts it again
    node test/browser/core/app.cjs        # start-up in one request, tabs, sign-out, live updates, the error card, clocks

`TZ_ID=America/Los_Angeles` runs any of them in a browser set to another time zone; times on screen must not move.
`ONLY=` narrows faults.cjs to one fault (part of its name) and app.cjs to one part (its function name); `PLACE=`
narrows faults.cjs to `first`, `gate`, `idle` or `save`. A script prints one line per check and exits 1 if any failed.

`flow.cjs`, `new.cjs` and `lib.cjs` are the journeys the audit was run with. To run one against a server that is
already up: `BASE=http://127.0.0.1:19705 node test/browser/core/flow.cjs`. One step of new.cjs, "phone number is taken
out of the message", reads the last bubble before the sent message has been drawn and fails on a fresh server
whatever the build; it is a fault in the step, kept as it was.
