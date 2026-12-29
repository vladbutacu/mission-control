---
title: Sam personal assistant
description: Choose a model, chat with Sam, set reminders and control access to Gmail and Google Calendar.
order: 5
---

# Sam personal assistant

Sam is optional. Ask a question, save a follow-up or review your day without opening a project or creating a ticket. [Try the demo](https://vladbutacu.github.io/mission-control/demo/#/assistant) with fictional meetings and reminders. It uses preset replies and resets when you reload.

## Choose a model

Open the private `file://` link printed by [Mission Control](../getting-started/install.md) on the computer running the service. Sam is off by default. Mission Control requires Pi agent core and SQLCipher even when Sam is off.

1. Go to **Settings → Agents → Assistant** and select **Set up Assistant**.
2. Select **Pi profile** if you have one, or **Custom endpoint**. For a custom endpoint, enter a provider name, the API base URL, the protocol (**Chat Completions** or **Responses**) and the model ID. Use HTTPS for a hosted model. A local server might use `http://127.0.0.1:8080/v1`.
3. Select **Test connection** to send synthetic data. Select **Preview**, check the model, destination and credential status, then **Save**. Mission Control remembers the provider across restarts.
4. Open **Assistant** in the sidebar. You can chat without connecting a Google account.

## Chat and charts

Start a conversation in **Chat**. Try “I have 90 minutes before a design review. Help me plan the preparation.” Ask a follow-up in the same chat to keep the context.

For a chart, give Sam the figures and specify the comparison. Try “Show meeting hours as a bar chart. Monday 3, Tuesday 2, Wednesday 4, Thursday 1, Friday 2.” Open **View data table** below the chart to check the values. The response depends on your model.

## Memory and reminders

Try “Remember that I prefer morning meetings” or “Remind me tomorrow at 11:15 to send the review notes.” Review and confirm the proposal in Chat. Use **Memory** to correct or forget saved items. Saved items and schedules belong to the current model and set of account permissions. Check them before changing access.

**Schedule** shows reminders and missed alerts. A focused Sam window can show an alert. On macOS, the running Mission Control service can also request a generic desktop alert when the browser is closed. A sleeping Mac checks overdue reminders after waking. **Sent to macOS** records a handoff. Notification settings and Focus determine whether you see the alert. Other platforms require a focused Sam window. Quiet hours run from 22:00 to 08:00 in the configured time zone. The 08:30 briefing groups open Inbox items. You can also ask for a recurring count of open Inbox items and follow-ups, then pause or remove it in Schedule. Recurring reviews run inside Mission Control for up to 60 runs or 30 days.

## Privacy and deletion

Sam sends your questions, eligible chat history, saved context and requested results to the chosen endpoint. Your provider may retain that data.

Local chat history stays encrypted until you clear it. The default storage directory is `~/.local/share/mission-control-sam`. Set `dataDirectory` to change this location. Keep it private because it holds the database and its key. Each endpoint, model, key, Google account and permission selection has separate history. **Delete** removes one chat. **Clear all chats** permanently deletes every chat and draft in the current assistant profile. There’s no recovery backup.

## Connect Gmail or Google Calendar

1. Open **Settings → Connectors** and choose **Gmail** or **Google Calendar**. Both work with Sam turned off.
2. Select **Sign in with Google**, choose an account and approve access. Sign in separately for each service. Choose **New account** to add another.
3. For Calendar, open **Access** and select the calendars you want to share. You can include shared calendars you can read.
4. To use a source in chat, open **Access**, check the displayed model and destination, enable **Allow Sam to read** and save. Sam needs a model that supports function calls. It can search and read mail and list events. This step grants no permission to send mail or change events.
5. To have Sam check for changes with Chat closed, enable **Monitor changes in the background** for that account. While Mission Control runs, Sam checks for new mail and changes to selected calendars about every five minutes. Check **Access** for the last successful check or any gaps.

Mission Control stores Google credentials in the connector vault. Monitoring sends changes and related evidence to the chosen model for review. In **Inbox**, open a suggestion to see its source, discuss it or dismiss it. You can edit proposed emails and event times locally.

Use **Sources** in Sam to return to Settings. In **Access**, turn off monitoring to keep only interactive reads, turn off sharing to stop future reads or choose **Disconnect** to remove the account from that connector. If another connector uses the same Google account, Mission Control keeps its access intact.

### Verify a Gmail mailbox for replies

Open **Gmail → Access → Grant reply access** and approve the separate Google permission. Choose **Verify mailbox**. Mission Control looks for a conversation addressed only to yourself with the exact subject **Mission Control reply verification**. If none is available, send yourself an email with that subject in Gmail and choose **Check again**.

Review the sender, recipient, thread and text before choosing **Send test reply**. Mission Control unlocks replies for that grant only after it finds the matching message in Gmail’s Sent folder. If the result is uncertain, **Check Gmail** checks again without resending. Each later reply requires its own approval. **Remove reply access** keeps read access and clears verification.

### Follow up on a linked ticket

In Sam’s Inbox, open the linked Gmail conversation and its project ticket. Choose the environment and milestone under **Customer follow-up**. Select **Prepare update** and compare the draft with the delivery events. A merge alone cannot confirm a deployment. Edit the response, then check the sender, recipient and message in Sam’s Gmail preview before confirming the send.

**Unlink conversation** removes the private association and leaves the project ticket intact.

### Move a Calendar event

Open **Google Calendar → Access → Grant Calendar write access**. Google grants permission to edit events across your calendars. Mission Control limits moves to a selected calendar you can edit. You can keep using local previews if you decline.

Ask Sam to move a single timed event. Check the calendar, event, participants, time zone, old and new times, conflicts and notification details before confirming. If someone changes the event during review, request a fresh preview. If the result is uncertain, check the event before proposing another move. **Remove Calendar write access** keeps the read connection.

## Startup configuration

Save a private JSON file outside the checkout and Mission Control state. Set `baseUrl` to the API root and `model` to the model ID your server accepts.

```json
{
  "inference": {
    "api": "openai-completions",
    "baseUrl": "http://127.0.0.1:8080/v1",
    "model": "my-model"
  }
}
```

To use a startup file, launch Mission Control with the following command and select **Assistant** in the sidebar.

```sh
HARNESS_SAM_CONFIG="$HOME/.config/mission-control/sam.json" mission-control
```

From a checkout, use `npm start` in place of `mission-control`. For a new macOS app installation, use `mission-control app install` instead. The app remembers the configuration path and any explicit Pi profile directory. Use `apiKeyFile` for a service that needs a key. The installer does not copy credentials or shell variables containing keys.

- For a hosted service, set its HTTPS API root, choose `openai-responses` or `openai-completions`, and set `apiKeyFile` to a private text file or `apiKeyEnv` to the name of an environment variable. Keep keys out of JSON. HTTP outside loopback requires an explicit `allowInsecureHttp: true` and sends the key and content unencrypted.
- To reuse a Pi profile, replace the `inference` object with `{"piProvider":"provider-name","model":"model-id"}`. Sam reads the matching entry from `models.json` and its API key from `auth.json` in `PI_CODING_AGENT_DIR` or `~/.pi/agent`. It never runs credential commands. You can override `api`, `reasoning`, `contextWindow` and `maxTokens` for the chosen model.
- Set the top-level `timeZone` to an IANA zone to override the computer’s time zone. Relative file paths resolve from the JSON file.

## Google sign-in for publishers

Register one [Google Desktop app](https://developers.google.com/identity/protocols/oauth2/native-app) for Mission Control. Enable the Gmail and Google Calendar APIs, configure consent and complete the applicable [Google verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification) before public distribution. [Gmail read access](https://developers.google.com/workspace/gmail/api/auth/scopes) is restricted. Include any transfer of mail to hosted models in the review.

Set the GitHub Actions repository variable `HARNESS_GOOGLE_CLIENT_ID` to the public desktop client ID. The release build embeds the ID. Keep secrets, client JSON and user tokens out of the release. For local development, set the same variable before `npm start` or `npm run build:server`.

For private builds without a publisher ID, an operator can use **Advanced setup → Import client JSON** once for both connectors or set `"google": {"clientFile":"desktop.json"}` beside `inference` in Sam’s configuration.
