import GObject from "gi://GObject";
import Cairo from "cairo";
import St from "gi://St";
import Gio from "gi://Gio";
import Meta from "gi://Meta";
import Shell from "gi://Shell";

import {
  Extension,
  gettext as _,
} from "resource:///org/gnome/shell/extensions/extension.js";
import * as Layout from "resource:///org/gnome/shell/ui/layout.js";
import * as Main from "resource:///org/gnome/shell/ui/main.js";
import {
  QuickToggle,
  SystemIndicator,
} from "resource:///org/gnome/shell/ui/quickSettings.js";

// Create the Quick Settings Toggle
const PaperShellToggle = GObject.registerClass(
  class PaperShellToggle extends QuickToggle {
    _init(extension) {
      super._init({
        title: _("PaperShell"),
        iconName: "view-reveal-symbolic",
        toggleMode: true,
      });
      // Bind the toggle state to the GSettings
      extension._settings.bind("enabled-state", this, "checked", 0);
    }
  },
);

// Toggle Indicator
const PaperShellIndicator = GObject.registerClass(
  class PaperShellIndicator extends SystemIndicator {
    _init(extension) {
      super._init();
      this.quickSettingsItems.push(new PaperShellToggle(extension));
    }

    destroy() {
      this.quickSettingsItems.forEach((item) => item.destroy());
      super.destroy();
    }
  },
);

const NOISE_TILE_SIZE = 256;

const PaperShellNoiseOverlay = GObject.registerClass(
  class PaperShellNoiseOverlay extends St.DrawingArea {
    _init(noisePattern = null) {
      super._init({
        reactive: false,
        can_focus: false,
        x: 0,
        y: 0,
      });

      this._noisePattern = noisePattern;
    }

    setNoisePattern(noisePattern) {
      this._noisePattern = noisePattern;
      this.queue_repaint();
    }

    vfunc_repaint() {
      const cr = this.get_context();

      if (this._noisePattern) {
        cr.setSource(this._noisePattern);
        cr.paint();
      }

      cr.$dispose();
    }

    vfunc_destroy() {
      this._noisePattern = null;
      super.vfunc_destroy();
    }
  },
);

export default class PaperShellExtension extends Extension {
  enable() {
    this._overlays = [];
    this._noiseTile = null;
    this._noisePattern = null;
    this._unredirectDisabled = false;
    // Load settings database
    this._settings = this.getSettings();

    // Setup Quick Settings
    this._updateIndicator();

    // Listen for changes to the Show Button switch
    this._showToggleId = this._settings.connect(
      "changed::show-quick-toggle",
      () => this._updateIndicator(),
    );

    // STATE LISTENER
    this._stateChangedId = this._settings.connect(
      "changed::enabled-state",
      () => {
        if (this._settings.get_boolean("enabled-state")) {
          this.enableOverlay();
        } else {
          this.disableOverlay();
        }
      },
    );

    this._opacityChangedId = this._settings.connect("changed::opacity", () => {
      this.setOpacity(this._settings.get_double("opacity"));
    });

    this._brightnessChangedId = this._settings.connect(
      "changed::noise-brightness",
      () => {
        if (this._overlays.length > 0) {
          this._ensureNoiseTile(
            this._settings.get_double("noise-brightness"),
            true,
          );
        }
      },
    );

    this._hideFullscreenId = this._settings.connect(
      "changed::hide-in-fullscreen",
      () => this._updateFullscreenVisibility(),
    );

    // NIGHT LIGHT SYNC
    this._colorSettings = new Gio.Settings({
      schema_id: "org.gnome.settings-daemon.plugins.color",
    });
    this._nightLightId = this._colorSettings.connect(
      "changed::night-light-enabled",
      () => {
        if (this._settings.get_boolean("sync-night-light")) {
          let nlEnabled = this._colorSettings.get_boolean(
            "night-light-enabled",
          );
          this._settings.set_boolean("enabled-state", nlEnabled);
        }
      },
    );

    // FULLSCREEN DETECTION
    this._fullscreenId = global.display.connect("in-fullscreen-changed", () => {
      this._updateFullscreenVisibility();
    });

    this._monitorsChangedId = Main.layoutManager.connect(
      "monitors-changed",
      () => {
        if (this._settings.get_boolean("enabled-state")) {
          this._rebuildOverlays();
        }
      },
    );

    // Enable overlay if the saved state is enabled
    if (this._settings.get_boolean("enabled-state")) {
      this.enableOverlay();
    }
  }

  // Manage the Quick Settings button
  _updateIndicator() {
    const show = this._settings.get_boolean("show-quick-toggle");

    if (show && !this._indicator) {
      this._indicator = new PaperShellIndicator(this);
      Main.panel.statusArea.quickSettings.addExternalIndicator(this._indicator);
    } else if (!show && this._indicator) {
      if (!this._settings.get_boolean("enabled-state"))
        this._settings.set_boolean("enabled-state", true);

      this._indicator.destroy();
      this._indicator = null;
    }
  }

  disable() {
    if (this._showToggleId) this._settings.disconnect(this._showToggleId);
    if (this._stateChangedId) this._settings.disconnect(this._stateChangedId);
    if (this._opacityChangedId)
      this._settings.disconnect(this._opacityChangedId);
    if (this._brightnessChangedId)
      this._settings.disconnect(this._brightnessChangedId);
    if (this._hideFullscreenId)
      this._settings.disconnect(this._hideFullscreenId);
    if (this._nightLightId) this._colorSettings.disconnect(this._nightLightId);
    if (this._fullscreenId) global.display.disconnect(this._fullscreenId);
    if (this._monitorsChangedId)
      Main.layoutManager.disconnect(this._monitorsChangedId);

    this.disableOverlay();

    if (this._indicator) {
      this._indicator.destroy();
      this._indicator = null;
    }

    this._settings = null;
    this._colorSettings = null;
  }

  _destroyNoiseResources() {
    this._noisePattern = null;

    for (const { overlay } of this._overlays) {
      overlay.setNoisePattern(null);
    }

    if (!this._noiseTile) return;

    this._noiseTile.finish();
    this._noiseTile = null;
  }

  _ensureNoiseTile(brightness = 0.5, forceRebuild = false) {
    if (this._noisePattern && !forceRebuild) return;

    this._destroyNoiseResources();

    const surface = new Cairo.ImageSurface(
      Cairo.Format.ARGB32,
      NOISE_TILE_SIZE,
      NOISE_TILE_SIZE,
    );
    const cr = new Cairo.Context(surface);

    cr.setOperator(Cairo.Operator.CLEAR);
    cr.paint();
    cr.setOperator(Cairo.Operator.OVER);

    const clampedBrightness = Math.max(0, Math.min(1, brightness));
    const spread = 0.35;

    for (let y = 0; y < NOISE_TILE_SIZE; y++) {
      for (let x = 0; x < NOISE_TILE_SIZE; x++) {
        const jitter = (Math.random() - 0.5) * spread;
        const shade = Math.max(0, Math.min(1, clampedBrightness + jitter));
        cr.setSourceRGBA(shade, shade, shade, 1);

        cr.rectangle(x, y, 1, 1);
        cr.fill();
      }
    }

    cr.$dispose();
    surface.flush();

    const pattern = new Cairo.SurfacePattern(surface);
    pattern.setExtend(Cairo.Extend.REPEAT);
    pattern.setFilter(Cairo.Filter.NEAREST);

    this._noiseTile = surface;
    this._noisePattern = pattern;

    for (const { overlay } of this._overlays) {
      overlay.setNoisePattern(this._noisePattern);
    }
  }

  _destroyOverlays() {
    for (const { overlay } of this._overlays) {
      overlay.destroy();
    }
    this._overlays = [];
  }

  _rebuildOverlays() {
    this._destroyOverlays();

    if (!this._settings || !this._settings.get_boolean("enabled-state"))
      return;

    this._ensureNoiseTile(this._settings.get_double("noise-brightness"));

    // Create one overlay per monitor so each StageView gets its own appropriately
    // scaled texture and stays in sync across monitor changes.
    const monitors = Main.layoutManager.monitors;
    for (let index = 0; index < monitors.length; index++) {
      const overlay = new PaperShellNoiseOverlay(this._noisePattern);
      overlay.add_constraint(new Layout.MonitorConstraint({ index }));

      Main.layoutManager.uiGroup.add_child(overlay);
      Shell.util_set_hidden_from_pick(overlay, true);

      this._overlays.push({ overlay, monitorIndex: index });
    }

    this.setOpacity(this._settings.get_double("opacity"));
    this._updateFullscreenVisibility();
  }

  _setUnredirectDisabled(disabled) {
    if (this._unredirectDisabled === disabled) return;
    this._unredirectDisabled = disabled;

    // GNOME 48+ exposes disable_unredirect/enable_unredirect on global.compositor;
    // older supported versions (46-47) use Meta.*_unredirect_for_display.
    if (typeof global.compositor?.disable_unredirect === "function") {
      if (disabled) {
        global.compositor.disable_unredirect();
      } else {
        global.compositor.enable_unredirect();
      }
    } else if (typeof Meta.disable_unredirect_for_display === "function") {
      if (disabled) {
        Meta.disable_unredirect_for_display(global.display);
      } else {
        Meta.enable_unredirect_for_display(global.display);
      }
    }
  }

  _updateFullscreenVisibility() {
    if (!this._settings || !this._settings.get_boolean("enabled-state")) {
      this._setUnredirectDisabled(false);
      return;
    }

    const hideInFullscreen = this._settings.get_boolean("hide-in-fullscreen");
    let hasVisibleOverlay = false;

    for (const { overlay, monitorIndex } of this._overlays) {
      const monitor = Main.layoutManager.monitors[monitorIndex];
      const isFullscreen = monitor ? monitor.inFullscreen : false;

      if (hideInFullscreen && isFullscreen) {
        overlay.hide();
      } else {
        overlay.show();
        hasVisibleOverlay = true;
      }
    }

    // Prevent Mutter from bypassing uiGroup via fullscreen unredirect / direct scanout
    // while at least one noise overlay is visible.
    this._setUnredirectDisabled(hasVisibleOverlay);
  }

  enableOverlay() {
    if (this._overlays.length > 0) return;

    this._rebuildOverlays();
  }

  disableOverlay() {
    this._setUnredirectDisabled(false);
    this._destroyOverlays();
    this._destroyNoiseResources();
  }

  setOpacity(value) {
    // Prevents the screen from becoming 100% opaque/black.
    let safeOpacity = value * 0.5;
    let actorOpacity = Math.floor(safeOpacity * 255);

    for (const { overlay } of this._overlays) {
      overlay.opacity = actorOpacity;
    }
  }
}
