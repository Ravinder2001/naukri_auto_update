# Naukri Auto Update

Refreshes your Naukri profile automatically by making a tiny edit to your resume headline: if it ends with a full stop, the full stop is removed; if not, one is added. Then it saves and checks that the save worked.

It runs on your own Mac, Monday to Friday at 8 AM, 11 AM, 2 PM and 4 PM (India time). You can change this. No AI, no paid services, no password stored in a settings file.

## You need

- A Mac
- [Node.js](https://nodejs.org) 20 or newer
- [Brave](https://brave.com) (Google Chrome is used if Brave is not installed)
- A Naukri account with a resume headline

## Start

Keep the project out of Desktop, Documents and Downloads, because macOS restricts background jobs there.

**1. Download and install**

```bash
mkdir -p ~/Applications && cd ~/Applications
git clone https://github.com/Ravinder2001/naukri_auto_update.git
cd naukri_auto_update
npm ci
cp .env.example .env
```

**2. Try it once**

```bash
npm run update
```

A separate browser window opens. The first time, log in to Naukri there with your email and password or OTP. It then updates your headline and prints `SUCCESS`, `NOT VERIFIED` or `FAILED`.

**3. Turn on the daily runs** (after a `SUCCESS`)

```bash
npm run schedule
```

**4. Turn on the dashboard**

```bash
npm run dashboard:always
```

Then open **http://127.0.0.1:4747** and bookmark it.

## Dashboard

- See the status, the next run and the log
- Change the run times and days
- Stop or start the schedule
- Run it now, and log in again if Naukri logged you out

Only your own Mac can open this page.

## How it works

1. macOS starts a very short check every 5 minutes. It does nothing unless a run is due.
2. The browser opens your Naukri profile, using its own profile and not your everyday one.
3. It adds or removes the final full stop and presses Save.
4. It reloads the page to check the headline, and checks if Naukri's "last updated" time moved.
5. It writes the result to the log.

| If your Mac is | What happens |
|---|---|
| Locked but awake | Runs on time |
| Asleep, restarted or shut down | The latest missed run that day happens once, after it wakes or you log in |
| Off all day | Missed runs are not carried to the next day |

If Naukri logs you out, asks for verification or refuses access, it pauses and shows a Mac notification. It never tries to get past a CAPTCHA or a block.

## Commands

| To do this | Run |
|---|---|
| Update now | `npm run update` |
| See the status | `npm run status` |
| Open the dashboard once | `npm run dashboard` |
| Turn off the daily runs | `bash setup-schedule.sh --remove` |
| Turn off the always-on dashboard | `bash setup-schedule.sh --dashboard-off` |
| Run the tests (never contacts Naukri) | `npm test` |

After updating Node.js or moving the folder, run `npm run schedule` and `npm run dashboard:always` again.

## Files

| File | What it is |
|---|---|
| `naukri-profile-refresh.js` | Opens Naukri and updates the headline |
| `mac-schedule.js`, `setup-schedule.sh` | Daily runs |
| `dashboard.js`, `dashboard.html` | Dashboard |
| `.env` | Your settings |
| `naukri-refresh.log` | Log of every run |
| `.naukri-chrome-profile/` | Your Naukri login. **Never share or upload it** |

`.env`, the log and your login are ignored by Git, so they are not uploaded.

## Please note

Naukri's terms do not clearly say whether automating your own profile is allowed, and its site tries to keep robots out. Your account could be restricted. Fewer runs a day means less risk. Use it at your own risk, and stop if Naukri shows a warning.

## Credit

Based on [ankitbaghel01/naukri_update](https://github.com/ankitbaghel01/naukri_update) by Ankit Baghel (ISC license).
