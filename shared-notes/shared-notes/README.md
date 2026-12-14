# Shared Notes

A notes app you and your friends edit together. Changes show up for everyone live. No accounts: friends open the link, type the **group password** once and they're in.

**Runs free, 24/7:** Cloudflare hosts the site (it never sleeps) and Supabase stores the notes. A daily job on Cloudflare (`worker.js`, schedule in `wrangler.jsonc`) pings the database so the free Supabase project never pauses; a GitHub Action does the same as a backup.

---

## How safe is it?

| | |
|---|---|
| ✅ Encrypted connection (HTTPS) | Nobody on your Wi-Fi can read your notes. |
| ✅ Group password, checked by the database | A leaked link or key alone shows **nothing**. The page can't skip the check because the database enforces it. |
| ✅ Brute-force limit | 5 wrong guesses per device locks it out for 10 minutes. |
| ✅ Trash bin | "Delete" moves a note to Trash for 30 days, and anyone can restore it. **Nobody can permanently delete through the app or the API**: trash empties itself after 30 days. |
| ⚠️ Members can still edit | Anyone with the password can change or empty a note's text. Only give it to people you trust. |
| ⚠️ Names aren't verified | "Last edited by" is whatever name someone typed. |
| ✅ History | Earlier versions of every note are kept (see *History*). |
| ⚠️ No automatic backups (free plan) | Tap **Backup** now and then (see *Backups*). |

**Don't store** passwords, bank or ID details, or anything you'd hate to see leaked.

---

## Setup (about 15–20 minutes)

### 1. Create the database (Supabase)
1. Sign up at **supabase.com** (free, no card) and click **New project**. Pick any name and a region close to you, and save the database password somewhere.
2. When it's ready, open **SQL Editor → New query**, paste everything in `supabase/schema.sql` and click **Run**. You should see "Success".
3. **Set your group password.** In a new query, run this, with your own password:
   ```sql
   select set_group_password('correct horse battery staple');
   ```
   Use a few random words (12+ characters). This is what friends will type.
4. **Turn on anonymous sign-ins:** go to **Authentication → Sign In / Providers** (or **Auth settings**), switch on **Allow anonymous sign-ins** and save. Each device gets an invisible "guest" login; the group password decides whether that guest can see notes.
5. Go to **Project Settings → API Keys** and copy the **publishable key** (or the legacy **anon** key). Then copy the **Project URL** (it's on the project home page, or under **Data API**).
   - Never use the **secret** or **service_role** key.

### 2. Connect the app
Open `js/config.js` and paste the two values:
```js
supabaseUrl: 'https://YOURPROJECT.supabase.co',
supabaseKey: 'sb_publishable_…',
```

### 3. Put the code on GitHub
1. Make a free account at **github.com** and click **New repository** (private is fine).
2. Click **uploading an existing file**, then drag in **everything inside this folder**, including the hidden `.github` folder. (On a Mac, press `Cmd+Shift+.` in Finder to show hidden folders.)
3. Click **Commit changes**.

### 4. Publish the site (Cloudflare Pages)
1. Sign up at **dash.cloudflare.com** (free).
2. Go to **Workers & Pages → Create → Pages → Connect to Git** and pick your repository.
3. Build settings: **Framework preset: None**, **Build command:** leave empty, **Build output directory:** `/`.
4. Click **Save and Deploy**. After about a minute you'll get a link like `https://shared-notes.pages.dev`.
5. Send friends the **link**, and send the **password** separately (e.g. say it out loud, or in a different chat).

Every time you change a file on GitHub, the site updates on its own.

### 5. Keep the database awake
In your GitHub repository go to **Settings → Secrets and variables → Actions → New repository secret** and add:
- `SUPABASE_URL`: your Project URL
- `SUPABASE_KEY`: your publishable or anon key

Then open the **Actions** tab, click **Keep Supabase awake → Run workflow** once to check it turns green.
(GitHub turns off scheduled actions in repos with no activity for 60 days. If you get an email about that, click to re-enable it.)

---

## Folders
Tabs above the list: **All**, one per folder, and **No folder**. **+ Folder** makes a new one.
- **New notes** go into whichever folder is open.
- **Move a note:** open it, then tap the folder button in its top bar.
- **Rename / delete:** select the folder; the options appear just under the tabs. Deleting a folder never deletes notes: they move to **No folder**.

**Already set up before folders existed?** Run `supabase/add-folders.sql` once in the SQL Editor. Until then, the app works as before, just without folders.

---

## On phones
The site adapts to phones and tablets. To use it like an app with its own icon:
- **iPhone/iPad (Safari):** tap **Share** → **Add to Home Screen**.
- **Android (Chrome):** tap **⋮** → **Add to Home screen** (or **Install app**).

It then opens full-screen without the browser bar. The back gesture returns to the note list.

---

## Everyday admin (SQL Editor)

| To… | Run |
|---|---|
| Change the password (people already in stay in) | `select set_group_password('new pass phrase');` |
| Kick everyone out and make them re-enter the password | `delete from public.members;` |
| Restore notes someone emptied | Open the note → **History** → pick a version → **Restore** |

If a friend leaves the group or the password leaks: change the password, then run the kick-out line. Everyone else just types the new password once.

## Backups
Tap **Backup** at the bottom of the note list:
- **Download full backup** saves a `.json` file with every note and folder. Keep this one; it's what you restore from.
- **Download as text** saves a `.txt` file you can read anywhere.
- **Restore from a backup** adds the notes from a `.json` backup into a **new folder** (e.g. "Restored Dec 7, 2026"). Nothing you already have is changed or replaced. Each note's old folder name is put at the start of its title, e.g. `[THINGS] Birthday`.

Doing a backup once a month is plenty.

## Bulletin board 📌
Tap **Bulletin board** at the top of the note list. It's a corkboard you both pin things to:
- **📝 Note**: a sticky note (pick a colour)
- **📷 Photo or GIF**: a picture or an animated GIF (up to 15 MB) with a caption
- **📅 Plan**: something to do, with a date. It shows a countdown ("in 7 days")
- **✨ Moment**: a memory with a date, some words and optionally a photo
- **🎙️ Voice memo**: a recorded message. Any other pin can carry a voice memo too (open it → **🎙️ Record**)

Tap **+ Pin** to add one. **Drag** a pin to move it; **tap** it to open, edit or remove it. One finger on the cork moves around, two fingers zoom (on a computer: scroll to move, Ctrl + scroll to zoom). **Fit** zooms out to the whole board. Everything shows up for both of you straight away.

Photos are shrunk before uploading and kept in a **private** Supabase storage bucket: only people who entered the group password can see them. The free plan has 1 GB of photo space, which is a few thousand photos.

"Remove" takes a pin off the board but nothing is deleted for good. **Backups** include the pins' text and dates (not the photos themselves).

## Voice memos 🎙️
- **In a note:** tap **🎙️** in the note's toolbar, tap the red button to record (up to 5 minutes), tap again to stop, listen back, then **Save**. Memos appear under the title with a play button for both of you. **Remove** takes one away.
- **On the bulletin board:** add a **🎙️ Voice memo** pin, or record one on any pin.
- The first time, your phone asks to use the microphone: tap **Allow**.
- Recordings are kept in the same private storage as photos (members only). Backups list which pins have a voice memo but don't include the audio.

## Folders on phones
When there are more folders than fit, use the **‹ ›** arrows or drag the **bar under the folders**. With a mouse you can also drag the row itself or use the scroll wheel.

## Backgrounds 🎨
Tap **🎨** at the bottom of the note list.
- **Shared with both**: you both see it.
- **Only this device**: just this phone/computer sees it, and it replaces the shared one there. Remove it to go back to the shared one.
- Upload a **picture**, an **animated GIF**, or a short **video** (MP4/WebM, up to 20 MB; it loops silently). Big photos are resized; GIFs and videos are kept as they are so they stay animated.
- **Dim** slider makes busy backgrounds easier to read on. The note panels turn see-through ("glass") over it.
- Videos pause when the app is in the background, and don't play if your phone has *Reduce Motion* on.

**Already set up before backgrounds existed?** Run `supabase/add-backgrounds.sql` once in the SQL Editor.

## Calls 📞 🎥 🖥️
Under the bulletin/whiteboard buttons you'll see who else has the app open (green dot). Tap **📞** for a voice call or **🎥** for a video call. The other person gets a ringing screen with **Answer**, **Video** or **Decline**. During a call: mute, camera on/off, switch camera (phones), **share your screen** (computers), hang up.

- **It only rings while the app is open** on the other device (a web app can't ring a closed phone). On iPhone, keep the app on screen during a call.
- If one of you has the app open on two devices, both ring; answering on one stops the other.
- **Screen sharing** works from computers (Chrome, Edge, Firefox, Safari on Mac). iPhones and iPads can watch a shared screen but can't share theirs.

**How safe it is**
- Every call is **encrypted** (browsers don't allow unencrypted calls). Audio and video go **straight between your two devices**, or, on networks that block that, through Cloudflare's relay, which only passes along encrypted data it can't read. **Nothing is recorded or stored.**
- Only devices that entered the group password can ring, answer or use the relay. Relay keys are handed out by `worker.js` only after checking membership, and stop working after 6 hours.
- **Security code:** during a call both screens show 🔒 and 4 emojis. If you both see the **same 4 emojis**, nobody else is in the middle of the call.
- **🛡️ Private mode** (next to the call buttons) sends calls through the relay so neither side sees the other's IP address. It needs the relay set up (below).

**Set up the relay (recommended, free, ~3 minutes).** Calls work on many networks without it, but mobile networks, VPNs and strict Wi-Fi need it.

*Free option, no card — Metered "Open Relay" (20 GB a month):*
1. Sign up at **dashboard.metered.ca/signup?tool=turnserver** and pick the **free** plan. When it asks for an app name, choose one (e.g. `ournotes`). That name is the first part of your `ournotes.metered.live` address.
2. In the Metered dashboard, open **TURN Server** (or **Developers**) and copy your **API key**.
3. Cloudflare dashboard → **Workers & Pages** → **sahred-notes** → **Settings** → **Variables and Secrets** → add two **Secrets**: `METERED_APP` = your app name (e.g. `ournotes`) and `METERED_API_KEY` = the API key. **Deploy**.

*Or Cloudflare's own relay* (1,000 GB a month free, but Cloudflare asks for billing details): **Realtime** → **TURN Server** → **Create**, then add Secrets `TURN_KEY_ID` and `TURN_KEY_API_TOKEN`. If both are set, Cloudflare's is used.

When the relay is in use, the 🔒 line during a call says **"via relay"**. 20 GB is roughly 15–40 hours of relayed video, or far more for voice.

⚠️ Internet calling is restricted in some countries (for example the UAE allows it only through licensed apps). Check what applies where you are.

**Already set up before calls existed?** Run `supabase/add-calls.sql` once in the SQL Editor.

## Hiding the sidebar
On a computer or tablet, the sidebar button next to **+ New** folds the note list away so a note gets the whole screen; the button in the top-left corner brings it back (or press **Ctrl + \\**). Each device remembers your choice.

## Whiteboard 🖍️
Tap **Whiteboard** at the top of the note list to draw together. You see each other's lines while they're being drawn.

**Toolbar** (tap a tool to use it; tap it **again** for its options):
- **🖊️ Tips**: Pen, Pencil (fine details), Marker (bold, square), Highlighter (see-through), Calligraphy (thick & thin). Size and opacity sliders with a live preview.
- **● Colour wheel**: drag on the wheel, set brightness and opacity, type a colour code, tap a ready-made colour or one of your recent ones, or **💧 Pick from board** to copy a colour that's already drawn.
- **🧽 Eraser**: *Rub out* erases just where you drag; *Whole lines* removes any line you touch. Its own size slider.
- **🪣 Fill**: tap inside a closed shape to colour it in.
- **▭ Shapes**: line, arrow, rectangle, circle, outlined or filled (hold Shift on a computer for straight lines, squares and circles).
- **✋ Move**: move around with one finger. (Two fingers always zoom and move, too.)
- **↶ ↷** Undo / redo your own actions (Ctrl/Cmd + Z, Ctrl/Cmd + Shift + Z). **⋯** zoom in/out, fit the whole page, clear the board (clear can be undone right after).
- Keyboard: **P** pen, **E** eraser, **F** fill, **S** shapes, **H** move, **I** pick colour.
- **•••** at the top → save the board as a picture, rename it, or start more boards with **+ New board…**

Nothing is deleted for good: undo, erasing whole lines and clearing only hide lines, and your tool choices are remembered on each device.

**Already set up before these existed?** Run `supabase/add-whiteboard.sql`, then `supabase/add-bulletin.sql`, then `supabase/add-voice-notes.sql`, then `supabase/add-whiteboard-tools.sql` once in the SQL Editor.

## History
Open a note and tap **History** to see earlier versions and restore one. A version is saved automatically every 10 minutes of editing, whenever the other person starts editing, and whenever a lot of text is deleted at once. Restoring is safe: the text it replaces goes into History too.

**Already set up before History existed?** Run `supabase/add-history.sql` once in the SQL Editor.

---

## Try it without any setup
Open the folder with any local web server, for example:
```bash
npx serve .        # or: python3 -m http.server
```
With `js/config.js` left empty, the app runs in **demo mode**: no password, notes are saved in your browser only, and two tabs stay in sync.

---

## How the code is organised

```
index.html              page layout
css/styles.css          all styling (light + dark)
js/
  config.js             ← the only file you need to edit
  main.js               wires everything together (views, access, sync)
  state.js              in-memory list of notes; UI re-renders from it
  lib/
    utils.js            DOM, debounce, "5m ago", safe localStorage
    identity.js         your display name + a per-browser id
    backup.js           backup download (.json / .txt) and restore
  store/
    index.js            picks a backend + documents the store interface
    supabaseStore.js    Supabase backend (guest sign-in, password, live updates)
    localStore.js       demo backend (this browser only)
  ui/
    list.js             sidebar list, search, notes/trash views
    editor.js           editor, autosave, live merge, read-only trash view
    dialog.js           in-page confirm / name / password dialogs
    status.js           connection dot + banners
    history.js          note history panel (view + restore versions)
    whiteboard.js       shared drawing board
    pinboard.js         bulletin board (notes, photos, plans, moments, voice)
    voice.js            voice memo recorder + play button
    background.js       shared / per-device backgrounds (picture, GIF, video)
    call.js             voice / video calls + screen sharing (WebRTC)
supabase/schema.sql     tables, password check, permissions, trash, history, live updates
worker.js               serves the site, call relay keys (members only), daily keep-alive
.github/workflows/
  keep-alive.yml        pings Supabase daily (backup for worker.js)
```

**Swapping the backend:** every store has the same functions (`ensureAccess`, `unlock`, `list`, `subscribe`, `create`, `update`, `cleanupTrash`), described at the top of `js/store/index.js`. To use Firebase, PocketBase or your own server instead, add a new file there that returns the same shape and point `createStore()` at it. The UI doesn't change.

**Adding a feature** usually touches one UI module, plus a column in `schema.sql` if it needs new data. For example, tags would mean a `tags text[]` column, chips in `ui/editor.js` and a filter in `ui/list.js`.

## Good to know
- **Two people typing in the same note at the same second:** the last save wins, and the app warns you when someone else is editing the note you have open.
- **Free plan space:** 500 MB of database is millions of words.
