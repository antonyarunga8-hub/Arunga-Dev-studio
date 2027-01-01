# Platforms

The web app is the first-class platform and the only client that exists today.

| Platform | Status |
|---|---|
| Web | **Available** for local use; not deployed. Used in Microsoft Edge on Windows; other browsers have not been tested systematically |
| Windows, macOS, Linux | **Planned** desktop app. Tauri 2 is proposed |
| Android, iOS | **Planned** companion app. Expo is proposed |

There are no native apps, installers or store listings. The proposed tools are not final decisions, and choosing them does not require replacing the web app or the API.

## Running the project

Development and testing have been done on Windows 11. The code uses Node.js and npm without Windows-only dependencies, so macOS and Linux are expected to work, but this has not been verified.

## What is ready for native apps

- The API accepts bearer tokens, so an app does not need browser cookies.
- Users can see and end the sessions on their devices.

Native apps still need a dedicated sign-in flow, secure token storage, push notifications, code signing and store accounts. See Phase 8 in [Implementation status](../IMPLEMENTATION_STATUS.md).
