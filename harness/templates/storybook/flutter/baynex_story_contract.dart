// Baynex Storybook contract v1 for Flutter Web.
//
// Copy this file into the app unchanged. `storybook-gate.mjs verify` reads the
// document title, the story root and the console marker written here, so a
// missing story, a blank screen or a swallowed build error fails the check
// instead of passing as "something was drawn".
import 'package:flutter/rendering.dart';
import 'package:flutter/scheduler.dart';
import 'package:flutter/widgets.dart';

const String baynexStoryTitlePrefix = 'baynex-story:';
const String baynexStoryMissingTitlePrefix = 'baynex-story-missing:';
const String baynexStoryUninstalledTitle = 'baynex-story-uninstalled';
const String baynexStoryRootIdentifier = 'baynex-story-root';
const String baynexStoryErrorMarker = 'BAYNEX_STORY_ERROR';

bool _installed = false;

/// Call once in `main()` before `runApp`. Release builds only log framework
/// errors at the default level, so each one is repeated with a fixed marker.
void installBaynexStoryContract() {
  if (_installed) return;
  _installed = true;
  final previous = FlutterError.onError;
  FlutterError.onError = (details) {
    debugPrint('$baynexStoryErrorMarker: ${details.exceptionAsString()}');
    previous?.call(details);
  };
  WidgetsFlutterBinding.ensureInitialized();
  PaintingBinding.instance.systemFonts.addListener(_relayoutForNewFonts);
}

/// Flutter Web downloads Japanese glyphs after the first frame. Chips and other
/// boxes that cached the narrower size would keep cutting their label off, so
/// everything is measured again once the font arrives. State is kept.
/// `RenderParagraph` keeps a second painter for intrinsic sizes that Flutter
/// does not refresh on a font change; measuring once at another scale does.
void _relayoutForNewFonts() {
  SchedulerBinding.instance.scheduleFrameCallback((_) {
    void visit(RenderObject object) {
      if (object is RenderParagraph) {
        final scaler = object.textScaler;
        object.textScaler = const TextScaler.linear(1.0009765625);
        object.getMaxIntrinsicWidth(double.infinity);
        object.textScaler = scaler;
      }
      object.markNeedsLayout();
      object.visitChildren(visit);
    }

    for (final view in RendererBinding.instance.renderViews) {
      view.visitChildren(visit);
    }
  });
}

/// `MaterialApp.title` of the Storybook app. Flutter Web copies it to
/// `document.title`. Pass `found: false` when the requested story is unknown;
/// never fall back to another story.
String baynexStoryTitle(String storyId, {bool found = true}) {
  if (!_installed) return baynexStoryUninstalledTitle;
  return '${found ? baynexStoryTitlePrefix : baynexStoryMissingTitlePrefix}$storyId';
}

/// Wraps the story itself, excluding the Storybook navigation around it.
class BaynexStoryRoot extends StatelessWidget {
  const BaynexStoryRoot({super.key, required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context) => Semantics(
    identifier: baynexStoryRootIdentifier,
    container: true,
    explicitChildNodes: true,
    child: child,
  );
}
