# adb output

Output of adb 1.0.41 (platform-tools 37.0.1) that test/adb.test.mjs parses. Recorded files were captured on
2026-11-15 with read-only commands only (nothing was installed, pushed or changed on the devices); getprop and package
lists keep only the lines the tests need. Some recorded files keep the CRLF line endings adb writes on Windows
(`.gitattributes` leaves this directory as it is), so the parsers are tested with both line endings.

Recorded:

| File | Command | Device |
| --- | --- | --- |
| `adb-version.txt` | `adb version` (first two lines) | |
| `devices-recorded.txt` | `adb devices -l` | five phones and an emulator |
| `getprop-bek749scrwv4wo8h.txt` | `adb shell getprop` | Redmi 22120RN86C, MIUI 14, API 33 |
| `getprop-968e9f18.txt` | `adb shell getprop` | Xiaomi Pad 23046RP50C, HyperOS 2, API 35 |
| `getprop-63751f63.txt` | `adb shell getprop` | OnePlus OPD2413, ColorOS 15, API 35 |
| `getprop-QV710AF65F.txt` | `adb shell getprop` | Sony XQ-AT72, API 31 |
| `getprop-BH900ASK9E.txt` | `adb shell getprop` | Sony G8441, API 28 |
| `pm-list-63751f63.txt`, `pm-list-BH900ASK9E.txt` | `adb shell pm list packages --show-versioncode` | |
| `dumpsys-package-pinyin4j-63751f63.txt` | `adb shell dumpsys package <pinyin4j>` (first 44 lines) | |
| `dumpsys-package-missing-63751f63.txt` | `adb shell dumpsys package <not installed>` | |
| `pm-path-pinyin4j-63751f63.txt` | `adb shell pm path <pinyin4j>` | |
| `content-call-settings-get-QV710AF65F.txt` | `adb shell content call --uri content://settings/system --method GET_system --arg screen_off_timeout` | |
| `content-call-unknown-authority-QV710AF65F.txt` | `adb shell content call --uri content://org.autojs.no.such.provider --method info` | |

Written from the texts of adb and Android (states and messages that cannot be produced on demand):
`devices-unauthorized.txt`, `devices-none.txt`, `devices-mixed.txt`, `error-*.txt`, `install-*.txt`, `push-*.txt`,
`content-call-bundle-json.txt`, `content-call-null.txt`, `content-call-security-exception.txt`.
