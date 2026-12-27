// Correlation ids and structured logging for Flutter / native apps.
// Counterpart of the server core (telemetry/correlation.mjs, telemetry/logger.mjs).

import 'dart:convert';
import 'dart:developer' as developer;
import 'dart:math';

import 'package:flutter/widgets.dart';

import 'baynex_telemetry_privacy.dart';

/// traceId: one user action end to end. sessionId: one app launch, random,
/// never derived from an account or a device.
class BaynexCorrelation {
  BaynexCorrelation._(this.traceId, this.sessionId);

  /// Starts a trace for one user action (a tap, a screen load, a job).
  factory BaynexCorrelation.start() =>
      BaynexCorrelation._(_hex(16), currentSessionId);

  static final Random _random = Random.secure();
  static final String currentSessionId = _hex(16);

  final String traceId;
  final String sessionId;

  static String _hex(int bytes) => List.generate(
    bytes,
    (_) => _random.nextInt(256).toRadixString(16).padLeft(2, '0'),
  ).join();

  /// Headers for one call to your own backend. Do not send them to third
  /// parties. Each call gets its own request id.
  Map<String, String> headers() => {
    'traceparent': '00-$traceId-${_hex(8)}-01',
    'x-request-id': _hex(16),
    'x-session-id': sessionId,
  };
}

enum BaynexLogLevel { debug, info, warn, error, fatal }

typedef BaynexLogSink = void Function(BaynexLogLevel level, String line);

/// One JSON line per event. No prose and no exception messages: pass an event
/// name, allowlisted fields and the error object.
class BaynexLogger {
  BaynexLogger({
    required this.service,
    required this.appEnv,
    this.appVersion,
    this.releaseSha,
    this.platform,
    Map<BaynexLogLevel, double>? sampleRates,
    BaynexLogSink? sink,
  }) : _rates = {..._defaultRates(appEnv), ...?sampleRates},
       _sink = sink ?? _developerSink;

  static const int maxLinesPerMinute = 120;

  final String service;
  final String appEnv;
  final String? appVersion;
  final String? releaseSha;
  final String? platform;
  final Map<BaynexLogLevel, double> _rates;
  final BaynexLogSink _sink;
  DateTime _windowStart = DateTime.fromMillisecondsSinceEpoch(0);
  int _windowLines = 0;
  int _droppedLines = 0;

  static Map<BaynexLogLevel, double> _defaultRates(String env) => switch (env) {
    'development' => {BaynexLogLevel.debug: 1, BaynexLogLevel.info: 1},
    'staging' => {BaynexLogLevel.debug: 0.1, BaynexLogLevel.info: 1},
    _ => {BaynexLogLevel.debug: 0, BaynexLogLevel.info: 0.1},
  };

  static void _developerSink(BaynexLogLevel level, String line) =>
      developer.log(line, name: 'baynex', level: 500 + level.index * 200);

  bool log(
    BaynexLogLevel level,
    String event, {
    BaynexCorrelation? correlation,
    String? route,
    Map<String, Object?>? fields,
    Object? error,
    StackTrace? stackTrace,
  }) {
    try {
      final ids = correlation ?? BaynexCorrelation.start();
      final severe = level.index >= BaynexLogLevel.warn.index;
      if (!severe && !_sampled(ids.traceId, _rates[level] ?? 0)) return false;
      final now = DateTime.now().toUtc();
      if (now.difference(_windowStart) >= const Duration(minutes: 1)) {
        _windowStart = now;
        _windowLines = 0;
      }
      // Failures still get through after the budget for routine lines is spent.
      final budget = severe ? maxLinesPerMinute * 2 : maxLinesPerMinute;
      if (_windowLines >= budget) {
        _droppedLines += 1;
        return false;
      }
      _windowLines += 1;
      final cleanFields = BaynexPrivacy.fields(fields);
      final cleanRoute = BaynexPrivacy.route(route);
      final stack = BaynexPrivacy.stack('${stackTrace ?? ''}', maxFrames: 8);
      _sink(
        level,
        jsonEncode({
          'ts': now.toIso8601String(),
          'level': level.name,
          'event':
              RegExp(
                r'^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){0,5}$',
              ).hasMatch(event)
              ? event
              : 'invalid_event_name',
          'service': service,
          'appEnv': appEnv,
          'appVersion': ?appVersion,
          'releaseSha': ?releaseSha,
          'platform': ?platform,
          'traceId': ids.traceId,
          'sessionId': ids.sessionId,
          'route': ?cleanRoute,
          if (cleanFields.isNotEmpty) 'fields': cleanFields,
          if (error != null)
            'error': {
              'errorName': '${error.runtimeType}',
              if (stack != null) 'stack': stack.split('\n'),
            },
          if (_droppedLines > 0) 'droppedLines': _droppedLines,
        }),
      );
      return true;
    } catch (_) {
      // Logging must never break the app; the failed line is dropped.
      return false;
    }
  }

  static bool _sampled(String traceId, double rate) =>
      rate >= 1 ||
      (rate > 0 &&
          int.parse(traceId.substring(24), radix: 16) / 0x100000000 < rate);
}

/// Records screen transitions by route name. Arguments are never read.
class BaynexNavigatorObserver extends NavigatorObserver {
  BaynexNavigatorObserver(this._record);

  final void Function(String type, String message, {Map<String, Object?>? data})
  _record;

  void _add(String action, Route<dynamic>? route) {
    final name = route?.settings.name;
    if (name == null || name.isEmpty) return;
    _record('navigation', name, data: {'action': action});
  }

  @override
  void didPush(Route<dynamic> route, Route<dynamic>? previousRoute) =>
      _add('push', route);

  @override
  void didPop(Route<dynamic> route, Route<dynamic>? previousRoute) =>
      _add('pop', previousRoute);

  @override
  void didReplace({Route<dynamic>? newRoute, Route<dynamic>? oldRoute}) =>
      _add('replace', newRoute);
}
