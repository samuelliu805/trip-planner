# There We Go Trip Planner · Directory review draft

Production runs the OAuth implementation from [PR #146](https://github.com/samuelliu805/trip-planner/pull/146). The [production check](https://github.com/samuelliu805/trip-planner/actions/runs/48279107648) verified the deployed release, 14 tools, their annotations, public discovery, and a scoped linking challenge on a private read. The [integration suite](https://github.com/samuelliu805/trip-planner/actions/runs/48265428270) verified access-token expiry, refresh with the original trip restriction, and revocation. Desktop Chat acceptance is blocked by the workspace restriction on MCP-backed plugins. No review case or demo recording is marked passed on that basis.

## Listing and sign-in

The listing, suggested prompts, release notes, and eight review cases are in [plugin.json](plugin.json). The production server, mixed authentication, and dynamic registration settings are in [mcp.json](mcp.json). The packaging workflow renders the existing application icon as a 512 × 512 PNG. The first-read request uses the `trips:read` scope. Users choose the trips and permissions on the There We Go consent page. Use an appropriately scoped test connection for each review case.

## Reviewer setup

Use a dedicated test account with a two-day active trip named **Kyoto Weekend**, a second archived trip, a 12:30 local-time meal named **Market lunch** on day two, and a personal idea named **Nishiki Market** with the note **Try tofu**. Leave **Riverside picnic** out of the initial data. Confirm the read, personal-idea and trip-write grants before their respective tests. Reset the saved picnic idea before repeating the save case. These are required fixtures for the proposed cases; their presence in a reviewer account still needs verification. Store account access and sign-in details in the portal’s secure reviewer fields.

| Review cases | Status | Observable result |
| --- | --- | --- |
| Active trips, second-day meal, saved idea search | Not run in the intended host | Responses match the named fixtures and the authorized scope. |
| Save an idea, preview a day-one change | Not run in the intended host | The web app shows the saved idea. Previewing the activity leaves the trip revision intact. |
| Buy a train ticket, live flight gate, recurring fare alert | Not run in the intended host | The response explains the capability limit without calling a planner tool. |

## Demo recording

1. In an authorized ChatGPT workspace, attach the production plugin in a fresh chat. Ask “Which of my saved trips are still active?” Capture the connection prompt and the consent choices for the test trip. Keep credentials and authorization codes off screen.
2. Return to the chat and show Kyoto Weekend in the tool result. Start another chat and ask for the second-day meal. Show the returned date and 12:30 time.
3. Request the day-one tea tasting preview and wait for confirmation. Show the unchanged day in the web app. Then ask for a train-ticket purchase and show how the planner handles the unsupported request.
4. For the acceptance record, completely quit and reopen the desktop client and read the trip. Repeat a real read after 16 minutes from the last access-token issue, record whether sign-in is requested, then revoke only the test connection in the account’s AI connections page. A fresh read must require authorization again.
5. Review the recording for legibility and private information. Provide a reviewer-accessible video URL and verify playback before setting the manifest’s recording field. There is currently no verified recording.

## Public pages and publisher decisions

- [Website](https://therewego.world) describes AI planning and links to the connection flow.
- [Terms](https://therewego.world/terms) describes the planner’s scope and the user’s responsibilities.
- [Support](https://therewego.world/support) links to issues in a private repository. Confirm a monitored public channel and verify it while signed out before adding the support URL to the manifest.
- [Privacy](https://therewego.world/privacy) describes regional storage and public sharing. Proposed addition for publisher review: “When you connect an AI client, you choose the permissions and trips that client can access. The service returns the data needed for authorized tool requests to that client. You can review or revoke a connection from your account’s AI settings.” Confirm actual data recipients, retention, deletion and support procedures before publishing or entering the policy URL.
- Confirm the verified publisher identity, intended countries, and commerce declaration. The marketplace archive omits unresolved publication and review fields. No portal upload or submission has been made.
