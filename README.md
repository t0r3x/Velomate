# Velomate — AI Cycling Training Dashboard

A cycling training dashboard that connects to **Garmin Connect** and uses **Google Gemini** to generate personalised, adaptive weekly training plans based on your actual ride data. Ships as a **Windows/macOS desktop app** with silent background auto-updates.

![Node](https://img.shields.io/badge/node-20+-green)
![Vue](https://img.shields.io/badge/vue-3-41b883)
![TypeScript](https://img.shields.io/badge/typescript-5-blue)
![Electron](https://img.shields.io/badge/electron-32-47848F)

## About this project

Velomate started out as a personal tool to solve a specific problem: I wanted a flexible, adaptive training plan that adjusted to my life. During a period in my life when things were tough and my energy levels were low, I still wanted to keep riding, but I couldn't bring myself to commit to expensive monthly subscriptions like JOIN, TrainerRoad, or Zwift. When you're struggling with energy or when you're just having trouble finding the time, paying a steep monthly fee creates uncomfortable pressure; you constantly worry whether you'll even be able to follow through on the commitment, turning what should be a healthy outlet into an extra burden.

To be fair, commercial platforms back their products with dedicated teams, extensive sports science, and deep professional engineering. But for my day-to-day needs, Velomate proved to work surprisingly well in practice. I strongly believe that incorporating smart AI into an application should be just as seamless, natural, and accessible as having a quick chat with an LLM. AI has become such a fundamental part of our lives, and leveraging adaptive training guidance shouldn't require complex overhead or a recurring monthly paywall.

**Yes, this project is roughly 95% "vibecoded" using AI.** But it wasn't just built on a whim. It took a clear vision, lots of tweaking and testing to turn it into a reliable, functional application. 

It was built with a clear purpose:
- **Heart Rate-Focused:** Train based on true physiological fatigue and internal load, not rigid power numbers. Have a power meter on one of your bikes? It is used as extra evidence, never as a requirement.
- **No Subscriptions & Open Source:** Free to use, modify, and self-host forever, a pressure-free alternative to paid cycling apps.
- **Accessible AI:** Powered by Google Gemini's free tier, bringing intelligent training guidance to everyone without monthly fees.
- **Privacy-First:** Your credentials, API keys, and ride data stay strictly on your machine.

To keep development moving quickly and make the app as accessible as possible without the hassle of self-hosting, I packaged it as an Electron desktop app. There is also a more fundamental reason you run it yourself, on your own computer or home server, instead of signing up for an online service: see [Why there is no hosted version](#why-there-is-no-hosted-version).

Whether you run it as a lightweight desktop app or self-host it via Docker on your home server, I hope Velomate makes your training a bit smarter and your rides a bit better, entirely on your own terms.

Feedback, bug reports, and contributions are always welcome!

---

## Why there is no hosted version

Velomate talks to Garmin Connect as **you**: you sign in with your own Garmin account, and the app uses the same services the Garmin Connect website and app use. That is what makes the full feature set possible:

- reading your rides with their heart rate zone split, power, RPE and feeling
- writing RPE and feeling back to Garmin, so both always agree
- uploading structured workouts and putting them on your Garmin calendar
- the route planner's popularity routing, unpaved sections and heatmap, and sending routes to Garmin as courses

Garmin does have an official API for third parties (the Garmin Connect Developer Program), but it is aimed at approved companies, works through server-to-server integrations and covers only part of the list above. There is no official way for a personal project to do all of this.

Working the way Velomate does is only sound when every athlete runs **their own copy, on their own computer or server**:

- **Your Garmin session stays with you.** Your login tokens are stored in your own local database and are only ever sent to Garmin. A central service would have to keep the Garmin sessions of all its users on one server, a risk no one should have to accept. See for yourself how the login works: [`sso.service.ts`](backend/src/services/sso.service.ts) signs in to Garmin (two-factor included) and [`garmin.service.ts`](backend/src/services/garmin.service.ts) stores and refreshes the tokens.
- **Your traffic looks like you.** Every request comes from your own computer and your own account, at the pace of one person, just like using Garmin Connect yourself. Many accounts behind one server address is the kind of traffic that gets rate-limited or blocked.
- **The rest stays local too.** Your Gemini key and your ride history never leave your machine either.

That is why Velomate comes as a desktop app, or as a web app you host yourself, but never as one shared service.

---

## What it does

- **Garmin Connect sync**: pulls your cycling activities automatically, indoor and Zwift rides included
- **AI training plans**: a two-week plan generated by Gemini and adapted every day to your actual load and fatigue. This week comes as full structured workouts, next week as an outline
- **Daily check-in**: tell it how you feel today on a 1-5 scale, with an optional note ("slept badly", "ran 10k yesterday"). It is the one input that works on rest days, and the plan re-evaluates as soon as you save it
- **Rate your rides in the app**: set RPE and post-ride feeling on any ride. They are written to Garmin Connect first, so the app and Garmin never disagree
- **Execution scoring**: after a ride the AI scores how well it matched the plan, 0-100, with a one-line explanation, based on zone data, RPE and feeling
- **See what changed and why**: when the plan rearranges itself, it lists exactly which days moved and gives the coach's reason
- **Trend card**: your own fitness, fatigue and form over 3, 6 or 12 months, with weekly load per heart rate zone and how you felt each day. Computed without the AI, so you can check the coach against plain numbers
- **Goal event**: give a race, tour or big ride a date and the plan works towards it, through base, build and peak to a taper in the final 10 days. The card shows where you are on the way
- **Free training mode**: swap the two-week schedule for a single "what should I ride next" suggestion with no fixed day, for when you don't want a calendar at all
- **Pick your AI model**: **Accurate** (reasons most carefully) or **Super fast** (a plan in seconds), or any model ID Google supports, including paid Pro tiers and models released after this app. If the chosen model is slow or out of free quota, it falls back automatically to the next one
- **HR zone analysis**: calculates your personal zones from LTHR and max HR, with Garmin data as a starting point, and warns when your zones look set too low
- **Power meter support**: rides with power show normalized power, intensity (IF) and your best 20 minutes. Your FTP is taken from Garmin and kept up to date, or set it yourself; Velomate suggests one from your best efforts and warns when it looks too low. Heart rate stays the basis, so bikes without a power meter work exactly as before, and workouts keep heart rate targets that work on every bike
- **Garmin workout sync**: uploads structured workouts straight to your Garmin calendar
- **Route planner**: loops to discover from any start, for road, gravel or MTB, built around Komoot Highlights and cross-checked against Garmin's popularity routing. Edit them by dragging, see how each fits your next planned session, and send them to Garmin as a course (see [Route planner](#route-planner))
- **Training pause/resume**: pause the plan (illness, travel, ...), with automatic pausing after a long stretch without rides
- **Status at a glance**: the header shows your last Garmin sync, which AI model is coaching you, your heart rate settings and, if you have a power meter, your FTP, and flags anything that needs attention. A plan, suggestion or route also says so when it did not come about as planned: a fallback AI model, Garmin or Komoot not answering
- **Built-in explanations**: a "?" on every card explains what you are looking at, from the score bands to how form is calculated
- **Themes**: dark (default), light and true black, plus one hidden extra
- **Works on a phone screen too** when you self-host it and open it in a mobile browser
- **Self-hosted data**: your Garmin/AI credentials and ride history stay in a local SQLite database; nothing is sent anywhere except Garmin and Gemini's own APIs

<p align="center">
  <img width="1400" height="1180" src="https://github.com/user-attachments/assets/343d13b9-68b0-4075-a0a0-0d3feac171b2" />
</p>

---

## Your AI coach

Velomate isn't a fixed training program you follow, it's built so the AI acts as an actual coach that adapts to *you*, not the other way around.

- **Tell it your goals**: goals and preferences are fed straight into every plan it generates
- **Tell it what you are training for**: set a goal event with a date and it plans the weeks towards it. The phase (base, build, peak, taper) is worked out from the calendar, not guessed by the AI, and it never pushes you on a day you are tired
- **Tell it your schedule**: set your preferred long-ride days and it shapes the week around them, instead of forcing a generic template on you
- **Tell it how you feel**: a daily check-in or a ride rating outranks anything it infers from heart rate. A bad day makes it hold back for the next few days; feeling good gets you a real training stimulus, not endless easy rides
- **It reads your actual training, not a script**: every regeneration looks at your recent rides (HR zones, power when you have it, duration, RPE, how you felt afterwards), your weekly volume and what you did or skipped from the previous plan, and adjusts the coming days from that, not from a static periodization chart
- **It keeps your rhythm**: the number of rides per week follows how often you actually ride, and hard sessions are never stacked on consecutive days. Both are checked in code after the AI answers: a plan that breaks them is sent back once with the broken rule named
- **It explains its reasoning**: each plan comes with its assessment of your fatigue and load, the focus for next week, and for every change a list of the days that moved and why
- **It scores how you actually rode**: after a workout, the AI compares what you did to what was intended and gives a 0-100 execution score with a one-line explanation, so you get feedback instead of a checkbox. With a power meter it sees past heart rate lag, so short sprints are judged on what you actually put out; forgot your heart rate strap? The ride is judged on its power instead of counting as an easy one. Riding less than planned makes it ease off; riding harder at a comfortable RPE tells it the session was too easy
- **You can push back on it**: skip today, move a session to another day, or pause training entirely (illness, travel, burnout) and the AI rebuilds the plan around that rather than rigidly marching on
- **It notices when you go quiet**: after a configurable number of inactive days it pauses training automatically instead of piling up stale, guilt-inducing plans
- **Or skip the schedule entirely**: switch to free training mode and it drops the two-week plan for a single next-workout suggestion you ride whenever suits you, syncing it to Garmin only once you're ready

In short: you set the direction and the boundaries, the AI works out the day-to-day path there, and re-plans every time your real training tells it something new.

---

## Route planner

Popular is not the same as worth riding. Garmin's popularity routing finds the efficient road everyone takes; Komoot's Highlights show where people actually enjoyed riding. The route planner combines the two, so you get loops that pass the places worth seeing, on the surface your bike is made for.

- **Built around clusters of highlights**: a single highlight in the middle of nowhere counts for little, several within 500 m of each other (a heath, a forest, a river bank) count for a lot. The AI picks which highlights each loop visits; code orders them, routes them and fits the distance
- **Highlights decide where, Garmin decides how to get there**: every stretch is routed by Garmin's popularity routing and by Komoot, and compared. By default Garmin's line is kept unless Komoot's passes clearly more highlights (or, for gravel, more unpaved road). Prefer Komoot, or an even balance, in the planner settings
- **Gravel means unpaved**: gravel and MTB routes are judged on their unpaved share everywhere, and drawn again on rougher roads when they come out too paved
- **No riding back the way you came**: in-and-back stubs to a highlight beside the road are cut, and the same road is never ridden twice, except leaving and returning home. A parallel path 100 m away is fine
- **Adventure mode**: steers away from roads you have already ridden (from your Garmin tracks) and shows how much of each route is new to you
- **Rework a route**: more unpaved, more paved, more highlights, shorter, longer, or a wish in your own words ("via the heath instead of along the canal")
- **Edit by dragging**, like Garmin's course editor: the route hangs on via points, and dragging the line or a point only redraws the stretch between its neighbours. Nearby highlights show as rings to steer by, with undo and redo (Ctrl+Z / Ctrl+Y)
- **Riding time and effort for you**: the time is based on your own pace, slower on unpaved and climbs, and each route is rated easy to very hard against your rides of the last 90 days
- **Fits your training**: each route shows how it fits your next planned session ("Fits Saturday's Long Ride: 2h00 planned, this route 1h56"). The planner reads the plan, it never changes it
- **Send to Garmin or download a GPX**, with the highlights as waypoints

<p align="center">
  <img width="968" height="732" alt="route-planner" src="https://github.com/user-attachments/assets/2e78ef05-9d81-476b-901d-3e4a995ee475" />
</p>

> The routing and highlight data come from Garmin's and Komoot's own (undocumented) web services. Only coordinates are sent to Komoot; the AI gets highlight names and distances, never your start location.

---

## Install (desktop app)

This is the easiest and the recommended way to run Velomate.

1. Go to the [Releases page](https://github.com/t0r3x/Velomate/releases) and download the latest installer for your OS:
   - **Windows** — `Velomate-Setup-x.y.z.exe`
   - **macOS** — `Velomate-x.y.z-arm64.dmg` (Apple Silicon only — Intel Macs aren't built)
2. Run the installer.
   - **Windows note**: the installer isn't code-signed yet, so SmartScreen will show an *"Windows protected your PC"* warning. Click **More info → Run anyway**.
   - **macOS note**: the app isn't code-signed/notarized yet, so Gatekeeper will block it as *"damaged"* — right-click the app → **Open** to bypass this once.
3. Launch **Velomate**. On first launch you'll be guided through setup:
   1. **Connect Garmin** — enter your Garmin Connect credentials
   2. **Add AI API key** — generate a 100% free Gemini API key at [aistudio.google.com/apikey](https://aistudio.google.com/apikey) using any regular Google account (no credit card or subscription required)
   3. **Confirm training profile** — review suggested HR zones from your ride history (and your FTP, if you ride with a power meter)
   4. **Generate your first plan** — one click

### Updates

Velomate checks for updates automatically in the background (every few hours) and downloads them silently. When a new version is ready, a banner appears at the top of the app — click **Restart & Install** whenever it's convenient. No manual download needed after the first install.

### Your data

All data (Garmin activities, AI plans, HR profile, settings) lives in a local SQLite database in your OS user-data folder, it is never touched by an update:

| OS | Location |
|---|---|
| Windows | `%APPDATA%\velomate\velomate.db` |
| macOS/Linux | `~/velomate/velomate.db` |

Logs live in a `logs/` subfolder of the app's own folder: on Windows that is the same `%APPDATA%elomate` folder, on macOS `~/Library/Application Support/Velomate/logs`. They are useful for debugging and other insights.

---

## Alternative: self-hosted (Docker)

If you'd rather run Velomate as a headless service on a home server / NAS instead of a desktop app, a Docker setup is included. It is still a single-user app (see [Why there is no hosted version](#why-there-is-no-hosted-version)): Velomate has no user accounts or login of its own, so run it for yourself and keep it on your home network rather than exposing it to the internet.

```bash
git clone https://github.com/t0r3x/Velomate.git
cd Velomate
docker compose up -d
```

Open **http://localhost:2012** and go through the same setup flow as above.

**Updating:**
```bash
git pull
docker compose up -d --build
```
Your data is preserved — `./data` is mounted as a volume and survives rebuilds.

**Custom port** — edit `docker-compose.yml`:
```yaml
ports:
  - "8080:2012"   # access on localhost:8080
```

**Logs** — rotate daily, kept for 30 days in `./logs/` by default:
```yaml
# docker-compose.yml
environment:
  - LOG_DIR=/app/logs
  - LOG_LEVEL=info   # debug / info / warn / error
```

**Backup:**
```bash
cp -r data/ velomate-backup-$(date +%Y%m%d)/
```

### Without Docker

Install [Node.js 20+](https://nodejs.org) (LTS) and run:
```powershell
npm run install-all   # install dependencies (run once)
npm run build         # build frontend + backend (run once, and after updates)
npm start             # start the server
```
Open **http://localhost:2012**. To keep it running in the background on Windows, use [NSSM](https://nssm.cc) or Windows Task Scheduler pointing to `node backend\dist\server.js`.

---

## Configuration

Everything is configured through the in-app settings. No environment variables or config files required for the desktop app.

---

## Development

Requires **Node.js 20+**.

```bash
npm run install-all      # install frontend + backend deps
npm run dev               # backend on :2012, frontend on :5173 (browser mode, no Electron)
npm run electron:dev      # same, but launches inside the Electron shell instead of a browser
npm run test:unit         # unit tests (no network, no AI calls): rules, phases, frontend/backend mirrors
npm run test:plans        # AI plan tests for six synthetic athletes (spends Gemini quota), report in backend/data/test/report.html
```

### Building & publishing the desktop app

```bash
npm run electron:build    # build installers into dist-electron/, no publish (use to test locally)
npm run electron:publish  # build + upload installers as a GitHub Release (requires GH_TOKEN with `repo` scope)
```

`electron-builder.yml` targets GitHub Releases as both the publish destination and the update feed (`t0r3x/Velomate`). Bump the `version` in [package.json](package.json) before every publish — that's what both the release tag and electron-updater's version check are based on.

---

## ☕ Support the project

If Velomate helps you train smarter on your own terms and you'd like to support its ongoing development (or buy me a coffee for the late-night prompt engineering), any support is deeply appreciated!

[![GitHub Sponsors](https://img.shields.io/badge/Sponsor-GitHub-ea4aaa?style=for-the-badge&logo=github)](https://github.com/sponsors/t0r3x)

---

## License

MIT
