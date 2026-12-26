# Shalba
Chat, moments, groups, calls, friend suggestions and nearby friends in an icon-inspired deep navy and electric blue theme, with scattered silver cloud details.

## Conversations and calls
- Chat updates live, and use **Reply** on a message (or swipe it on a phone) to quote that exact message. Replies link back to the original.
- The chat inbox has **All**, **Unread**, and **Favourites** filters. Archive, favourite, mute, and mark-unread actions are available from the conversation menu; long-press or right-click a person in a list for the same quick actions.
- The **Call** tab keeps voice and video in one place; each friend has separate **Voice** and **Video** actions. The Call button in a conversation opens the same choice.
- Copy text from a message using its **Copy** action. **Moment** supports photos, videos, voice notes, captions and original music, and automatically disappears after 24 hours.

## Preview images
![Shalba app icon](icon-512.png)

## Staying signed in and chat lock
Sign-in lasts a year and renews on each visit. Chat lock is under You, Settings; it uses your password and is set per device.

## Put it live on Render
1. Unzip. On GitHub, make a new private repository and upload everything inside the folder (including the `test` folder).
2. On render.com choose New, then Web Service, and pick that repository.
3. Runtime: Node. Build command: `npm install`. Start command: `npm start`.
4. Deploy, then open your https address.

**Free plan warning:** Render's free service sleeps after 15 minutes and erases all accounts,
messages and pictures when it sleeps, restarts or redeploys. To keep them, choose the paid
Starter instance, add a disk mounted at `/var/data`, and set `DATA_DIR` to `/var/data`.

## Password reset
Every new account gets a secret key, shown once. Username + secret key sets a new password,
and a fresh key is issued. No email is needed. Signed-in users can make a new key under You, Settings.
If someone loses both their password and key, the account cannot be recovered.

## Optional settings
- `ADMIN_USERS`: your username, to get the Admin page (create the account first).
- `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT`: notifications while the app is closed.
- `TURN_KEY_ID`, `TURN_API_TOKEN`: Cloudflare relay so calls work on strict networks.

## On your computer
Install Node 20+, then `npm install`, `npm start`, open http://localhost:3000. Tests: `npm test`.

## Before opening to the public
Messages are not end-to-end encrypted. Add a privacy policy and terms; the 18+ box is only a promise.

## Moments and privacy
- A moment can be a photo, video, text card or voice message, with a caption, tags and one of Shalba's own songs. It disappears after 24 hours.
- You, Settings, Privacy: choose who sees you online (friends by default) and who sees your moments.
- The songs are in `music.js`. They are original tunes. Only add music you have the right to use.
