# Daily content: "Did you know?" facts and Question of the day

Code: `src/modules/daily/`. The app's Home reads two endpoints:

| Endpoint | What |
| --- | --- |
| `GET /api/facts/today` | `{ day, facts: [5 facts] }` |
| `GET /api/questions/today` | today's question, live vote counts, your vote and streak (signed in) |
| `POST /api/questions/:id/vote` `{ optionId }` | one vote per account; returns the same shape |

## Where a day's content comes from

The day turns over at **6 AM India time**.

1. **AI (automatic), one of two ways:**
   - **Claude plan (current setup).** A scheduled Claude task runs daily at about
     05:40 IST. It reads recent content (to avoid repeats), researches 5 sourced
     facts and a question on the web, and starts the `Daily content` GitHub
     Actions workflow with `action=publish`. The workflow holds `ADMIN_API_KEY`
     as a GitHub secret and calls `POST /api/daily/admin/publish`, so the key is
     never in the task. The set is stored for that day and shows from 6 AM.
   - **API key.** With `ANTHROPIC_API_KEY` set on Render, the server writes the
     set itself from 6 AM (worker tick, or the first Home visit). Without the
     key this path is simply off.

   Either way every fact needs an https source, and anything that fails the
   checks in `ai/dailyParse.js` is dropped.
2. **Pinned by you.** A fact or question with `day: "YYYY-MM-DD"` shows on that
   day. Pinned facts come first; if a day has several questions, the newest
   one wins.
3. **Evergreen rotation.** Rows without a `day` (the 10 starter facts and 4
   starter questions, plus anything you add without a day) rotate daily. This is
   what shows if the AI job is off or fails.

## Adding or changing content (no app update, no redeploy)

Send `X-Admin-Key: $ADMIN_API_KEY` with each request.

```bash
API=https://triptape-api.onrender.com/api
KEY=your-admin-key

# Add an evergreen fact (leave out "day"), or pin it with "day": "2026-12-25"
curl -X POST $API/facts -H "X-Admin-Key: $KEY" -H 'content-type: application/json' -d '{
  "key": "chitkul-last-village",
  "category": "Geography",
  "hook": "The last inhabited village before Tibet",
  "title": "Chitkul is the last village on the old India–Tibet trade road",
  "place": "Chitkul",
  "where": "Himachal Pradesh",
  "regionKey": "himachal-pradesh",
  "imageUrl": "https://…/chitkul.jpg",
  "story": ["Paragraph one.", "Paragraph two."],
  "quick": [{"label": "Best time", "value": "May–Oct"}]
}'

# Add a question (2–4 options; ids are made from the names)
curl -X POST $API/questions -H "X-Admin-Key: $KEY" -H 'content-type: application/json' -d '{
  "key": "winter-weekend",
  "question": "Best winter weekend from Delhi?",
  "options": [
    {"name": "Kasol", "where": "Kullu, HP", "regionKey": "himachal-pradesh", "imageKey": "kasol"},
    {"name": "Nainital", "where": "Nainital, UK", "regionKey": "uttarakhand", "imageKey": "nainital"}
  ]
}'

curl -X PATCH $API/facts/chitkul-last-village -H "X-Admin-Key: $KEY" -H 'content-type: application/json' -d '{"hook": "New hook"}'
curl -X DELETE $API/facts/chitkul-last-village -H "X-Admin-Key: $KEY"   # switches it off
curl "$API/facts?day=2026-12-15" -H "X-Admin-Key: $KEY"                 # list (also ?day=none, ?source=ai)

# Store a day's set yourself (same shape and checks the scheduled task uses)
curl -X POST $API/daily/admin/publish -H "X-Admin-Key: $KEY" -H 'content-type: application/json' -d '{
  "day": "2026-12-16", "facts": [ ...5 facts as above, each with "sourceUrl"... ],
  "question": {"question": "...?", "options": [ ...4 options... ]}
}'
curl $API/daily/admin/recent -H "X-Admin-Key: $KEY"   # recent titles, to avoid repeats

# With ANTHROPIC_API_KEY on the server: run today's AI job now (force=1 replaces today's set)
curl -X POST "$API/daily/admin/refresh?force=1" -H "X-Admin-Key: $KEY"
curl $API/daily/admin/status -H "X-Admin-Key: $KEY"
```

Photos: give `imageUrl` (any https image), or `imageKey`, one of the photos
bundled in the app (`content/images.js`).

## Settings (Render → triptape-api → Environment)

| Variable | |
| --- | --- |
| `ANTHROPIC_API_KEY` | optional: lets the server write the set itself (shared with Region Hub news). Not needed with the Claude plan task |
| `ADMIN_API_KEY` | any random string, 16+ characters; add the same value as the `ADMIN_API_KEY` GitHub Actions secret |
| `DAILY_AI_ENABLED` | `false` to stop the AI job (rotation only) |
| `DAILY_AI_MODEL` | default `claude-opus-5-5` |
