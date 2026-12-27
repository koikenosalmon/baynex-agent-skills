# Native Bridge Contract (iOS Swift / Android Kotlin -> Flutter -> Baynex)

Silent runtime anomalies (e.g., `AVAudioEngine` microphone tap returning 0 buffers, `AVAudioSession` stuck route, Android `AudioRecord` read stall, native watchdog timeout) often happen inside native code without crashing the app or throwing a Dart exception.

This contract defines the standard `MethodChannel` payload so iOS Swift and Android Kotlin layers can forward native anomalies to `BaynexErrorMonitor.attachNativeMethodChannel(...)`.

## 1. Channel Name & Method

- **MethodChannel**: `jp.baynex.error_monitor/native`
- **Method**: `reportNativeAnomaly`
- **Arguments** (`Map<String, Any>`):

| Field | Type | Required | Example / Allowed Values |
| --- | --- | --- | --- |
| `source` | `String` | No (auto-detected) | `"native_ios"` / `"native_android"` |
| `category` | `String` | Yes | `"silent_anomaly"` / `"watchdog"` / `"permission_error"` / `"crash"` |
| `severity` | `String` | Yes | `"critical"` / `"high"` / `"medium"` / `"low"` |
| `errorCode` | `String` | Yes | `"AUDIO_INPUT_STALL"`, `"AV_SESSION_INTERRUPTION_STUCK"`, `"WATCHDOG_TIMEOUT"` |
| `title` | `String` | Yes | `"マイク入力停滞（音声無反応）"` |
| `message` | `String` | Yes | `"AVAudioEngine tap received 0 PCM buffers for 5000ms after session resume"` |
| `selfRecovered` | `Bool` | Yes | `false` (immediate ticket for `high`), `true` (threshold-gated) |
| `location` | `String` | No | `"AudioCaptureService.swift:startInputTap"` |
| `stackTrace` | `String` | No | Optional native stack summary |
| `context` | `Map` | No | Structured non-PII diagnostics (e.g. `route`, `sampleRate`, `stallDurationMs`, `recoveryAttempted`). **NEVER attach raw PCM audio, transcripts, screenshots, emails, or tokens.** |
| `errorClass` | `String` | No | `"silent_anomaly"`, `"permission"`, `"storage"` … (list in the monitoring guide). Omit it to let Baynex decide |
| `route` | `String` | No | Screen route pattern such as `"/lesson/:id"` |

`context` accepts allowlisted keys only (`sampleRate`, `stallDurationMs`, `bufferCount`, `state`, `networkType` …) with numbers, booleans or code-like values. Other keys are dropped. Put project-specific numbers under `metrics`. `traceId`, `sessionId` and breadcrumbs are added on the Flutter side.

## 2. iOS Swift Snippet (`AVAudioEngine` Watchdog Example)

```swift
import Flutter

final class BaynexNativeAnomalyBridge {
  private let channel: FlutterMethodChannel

  init(messenger: FlutterBinaryMessenger) {
    self.channel = FlutterMethodChannel(
      name: "jp.baynex.error_monitor/native",
      binaryMessenger: messenger
    )
  }

  func reportSilentAnomaly(
    errorCode: String,
    title: String,
    message: String,
    severity: String = "high",
    category: String = "silent_anomaly",
    selfRecovered: Bool = false,
    location: String,
    context: [String: Any] = [:]
  ) {
    let payload: [String: Any] = [
      "source": "native_ios",
      "category": category,
      "severity": severity,
      "errorCode": errorCode,
      "title": title,
      "message": message,
      "selfRecovered": selfRecovered,
      "location": location,
      "context": context,
    ]
    DispatchQueue.main.async {
      self.channel.invokeMethod("reportNativeAnomaly", arguments: payload)
    }
  }
}
```

## 3. Android Kotlin Snippet (`AudioRecord` / Lifecycle Watchdog Example)

```kotlin
import android.os.Handler
import android.os.Looper
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodChannel

class BaynexNativeAnomalyBridge(messenger: BinaryMessenger) {
  private val channel = MethodChannel(messenger, "jp.baynex.error_monitor/native")
  private val mainHandler = Handler(Looper.getMainLooper())

  fun reportSilentAnomaly(
    errorCode: String,
    title: String,
    message: String,
    severity: String = "high",
    category: String = "silent_anomaly",
    selfRecovered: Boolean = false,
    location: String,
    context: Map<String, Any?> = emptyMap()
  ) {
    val payload = mapOf(
      "source" to "native_android",
      "category" to category,
      "severity" to severity,
      "errorCode" to errorCode,
      "title" to title,
      "message" to message,
      "selfRecovered" to selfRecovered,
      "location" to location,
      "context" to context,
    )
    mainHandler.post {
      channel.invokeMethod("reportNativeAnomaly", payload)
    }
  }
}
```

## 4. Flutter Wiring

```dart
final monitor = BaynexErrorMonitor.initialize(
  BaynexErrorMonitorConfig(
    projectId: const String.fromEnvironment('BAYNEX_PROJECT_ID'),
    token: const String.fromEnvironment('BAYNEX_ERROR_TOKEN'),
    environment: const String.fromEnvironment('APP_ENV', defaultValue: 'production'),
    appVersion: packageInfo.version,
    buildNumber: packageInfo.buildNumber,
  ),
);
monitor.attachNativeMethodChannel(
  const MethodChannel('jp.baynex.error_monitor/native'),
);
```
