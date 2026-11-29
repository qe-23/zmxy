/* ZM4 PC port - native bridge shim.
 *
 * The Android build calls Java static methods through jsb.reflection and relies
 * on browser-ish timers plus a couple of engine globals that do not exist on
 * this Win32 runtime. This file fills those gaps.
 *
 * Rules learned while debugging this build:
 *   - `this` at IIFE top level is undefined (strict mode), resolve the global
 *     object explicitly.
 *   - Native jsb functions do not survive Function.prototype.apply, always call
 *     them directly.
 *   - The offline bundle replaces console.log, so keep the original reference.
 *   - Everything is ASCII: the console is codepage 936.
 */
(function () {
    var g = Function('return this')();

    var RAW_LOG = (typeof console !== 'undefined' && console.log) ? console.log : null;

    // stdout stops being useful once the offline bundle replaces console, and
    // jsb.fileUtils is not registered here, so the native sink added to
    // ScriptingCore is the only dependable channel.
    function LOG(m) {
        try { if (typeof __pcWriteLog === 'function') __pcWriteLog(String(m)); } catch (e) {}
        try { if (RAW_LOG) RAW_LOG(m); } catch (e) {}
    }
    g.__pcLog = LOG;

    /* ------------------------------------------------------------------ *
     * 1) jsb.reflection.callStaticMethod
     * ------------------------------------------------------------------ */
    var j = (typeof jsb !== 'undefined') ? jsb : (g.jsb = {});
    if (!j.reflection) j.reflection = {};

    var unknownCalls = {};

    function logUnknown(cls, method) {
        var k = cls + '#' + method;
        if (unknownCalls[k]) return;
        unknownCalls[k] = 1;
        LOG('[BRIDGE] unimplemented call: ' + k);
    }

    var FAKE_PID = 10000 + Math.floor(Math.random() * 1000);

    /* Real process identity. The offline bundle stores the requesting pid in
     * its restart intent and only consumes the intent when the booting process
     * can prove it is either that pid or its direct successor, so these two
     * values have to be genuine rather than a constant. */
    function nativePid() {
        try { if (typeof __pcPid === 'function') return __pcPid(); } catch (e) {}
        return FAKE_PID;
    }
    function nativePrevPid() {
        try { if (typeof __pcPrevPid === 'function') return __pcPrevPid(); } catch (e) {}
        return 0;
    }

    var impl = {
        'org/cocos2dx/zmxy/m4399/AppActivity': {
            'setOfflineBackReady': function () { return; },
            'getOfflineBackReady': function () { return true; },
            'pressBackButton': function () { return; },
            'cancelPressBackButton': function () { return; },
            'endGame': function () { return; },
            'setKeyBoardMove': function () { return; },
            'showNativeDialog1': function () { return; },
            'showNativeDialogCallBack': function () { return; }
        },
        'org/cocos2dx/zmxy/m4399/OfflineProcessRestart': {
            /* The Java layer kills the activity and boots a new one; the bundle
             * writes a restart intent to localStorage first and validates it on
             * the next bootstrap. Here the same effect comes from
             * cc.director.restart(): Director::restartDirector() resets the
             * scene, caches and scheduler, then dispatches kRestartGame, which
             * destroys the SpiderMonkey runtime and re-runs
             * applicationDidFinishLaunching -> jsb_boot.js -> main.js.
             *
             * That is a genuinely fresh top level, so the bundle's
             * "offline-active-role" is read again and '代金券道具编号冲突'
             * cannot happen - the catalog it collides with lives in the context
             * that was just destroyed. Spawning a second process is not needed
             * and does not work on this runtime.
             *
             * Deferred by one timer on purpose: the caller is a touch handler
             * whose scene is about to be released. */
            'request': function () {
                if (g.__pcRestarting) {
                    LOG('[RESTART] already pending');
                    return true;
                }
                g.__pcRestarting = true;
                LOG('[RESTART] VM restart requested, pid=' + nativePid());

                var fire = function () {
                    try {
                        cc.director.restart();
                        LOG('[RESTART] director.restart queued');
                    } catch (e) {
                        LOG('[RESTART] director.restart threw ' + e);
                        g.__pcRestarting = false;
                    }
                };
                try {
                    if (typeof g.setTimeout === 'function') g.setTimeout(fire, 120);
                    else fire();
                } catch (e) {
                    LOG('[RESTART] schedule failed ' + e);
                    fire();
                }
                return true;
            },
            'consumePreviousPid': function () { return nativePrevPid(); },
            'myPid': function () { return nativePid(); }
        },
        'android/os/Process': {
            'myPid': function () { return nativePid(); }
        }
    };

    function bridgeDispatch(method) {
        switch (method) {
            case 'requestExport': return false;
            case 'requestImport': return false;
            case 'takeResult': return null;
            default: return undefined;
        }
    }

    var BRIDGE_CLASS_HINTS = /Bridge|PatchStore|SaveData|Storage/i;

    j.reflection.callStaticMethod = function (cls, method) {
        var args = Array.prototype.slice.call(arguments, 2);

        var group = impl[cls];
        if (group && typeof group[method] === 'function') {
            try {
                return group[method].apply(null, args);
            } catch (e) {
                LOG('[BRIDGE] ' + cls + '#' + method + ' threw: ' + e);
                return null;
            }
        }

        if (/PatchStore/.test(String(cls)) && method === 'resolve') {
            return '';
        }

        if (BRIDGE_CLASS_HINTS.test(String(cls))) {
            var r = bridgeDispatch(method);
            if (r !== undefined) return r;
        }

        logUnknown(cls, method);
        return undefined;
    };

    LOG('[BRIDGE] reflection shim installed, pid=' + FAKE_PID);

    /* ------------------------------------------------------------------ *
     * 2) setTimeout / setInterval on top of the Scheduler
     *
     * cocos2d-js installs these in jsb_cocos2d.js, but they never reached the
     * global object in this build, and offline-base.js gates its entire startup
     * (cc.loader.loadJs of the game scripts) behind setTimeout.
     * ------------------------------------------------------------------ */
    var timerSeq = 0;
    var timers = {};
    var REPEAT_FOREVER = (typeof cc !== 'undefined' && typeof cc.REPEAT_FOREVER === 'number')
        ? cc.REPEAT_FOREVER : 2147483647;

    function runTimerCode(obj) {
        if (typeof obj.code === 'function') {
            try {
                obj.code.apply(null, obj.args || []);
            } catch (e) {
                LOG('[BRIDGE] timer callback threw: ' + e);
            }
        } else {
            try {
                (0, eval)(String(obj.code));
            } catch (e) {
                LOG('[BRIDGE] timer eval threw: ' + e);
            }
        }
    }

    g.setTimeout = function (code, delay) {
        var id = ++timerSeq;
        var obj = { id: id, code: code, args: Array.prototype.slice.call(arguments, 2) };
        timers[id] = obj;
        try {
            cc.director.getScheduler().schedule(function () {
                delete timers[id];
                runTimerCode(obj);
            }, obj, (delay || 0) / 1000, 0, 0, false, 'pctimer' + id);
        } catch (e) {
            LOG('[BRIDGE] setTimeout failed: ' + e);
        }
        return id;
    };

    g.setInterval = function (code, delay) {
        var id = ++timerSeq;
        var obj = { id: id, code: code, args: Array.prototype.slice.call(arguments, 2) };
        timers[id] = obj;
        try {
            cc.director.getScheduler().schedule(function () {
                runTimerCode(obj);
            }, obj, (delay || 0) / 1000, REPEAT_FOREVER, 0, false, 'pcinterval' + id);
        } catch (e) {
            LOG('[BRIDGE] setInterval failed: ' + e);
        }
        return id;
    };

    g.clearTimeout = function (id) {
        var obj = timers[id];
        if (!obj) return;
        try { cc.director.getScheduler().unschedule('pctimer' + id, obj); } catch (e) {}
        try { cc.director.getScheduler().unschedule('pcinterval' + id, obj); } catch (e) {}
        delete timers[id];
    };
    g.clearInterval = g.clearTimeout;

    LOG('[BRIDGE] timers ready, typeof setTimeout=' + typeof g.setTimeout);

    /* ------------------------------------------------------------------ *
     * 3) Director event emitter
     *
     * cocos2d-x 3.6 Director is a plain Ref with no on/off/emit, but the
     * offline bundle calls cc.director.on(cc.Director.EVENT_AFTER_UPDATE, ...).
     * Without this the bundle aborts near its end.
     * ------------------------------------------------------------------ */
    (function installDirectorEmitter() {
        if (typeof cc === 'undefined' || !cc.director) return;
        var d = cc.director;
        if (typeof d.on === 'function') {
            LOG('[BRIDGE] director.on already present');
            return;
        }

        var listeners = {};

        d.on = function (type, cb, target) {
            if (typeof cb !== 'function') return cb;
            (listeners[type] || (listeners[type] = [])).push({ cb: cb, target: target });
            return cb;
        };
        d.once = function (type, cb, target) {
            var wrap = function () {
                d.off(type, wrap, target);
                return cb.apply(target || d, arguments);
            };
            return d.on(type, wrap, target);
        };
        d.off = function (type, cb, target) {
            var arr = listeners[type];
            if (!arr) return;
            if (!cb) { delete listeners[type]; return; }
            for (var i = arr.length - 1; i >= 0; --i) {
                if (arr[i].cb === cb && (!target || arr[i].target === target)) arr.splice(i, 1);
            }
        };
        d.emit = function (type, arg) {
            var arr = listeners[type];
            if (!arr || !arr.length) return;
            var copy = arr.slice(0);
            for (var i = 0; i < copy.length; ++i) {
                try {
                    copy[i].cb.call(copy[i].target || d, arg);
                } catch (e) {
                    LOG('[BRIDGE] emit(' + type + ') threw: ' + e);
                }
            }
        };

        var AFTER_UPDATE = (cc.Director && cc.Director.EVENT_AFTER_UPDATE) || 'director_after_update';
        try {
            cc.director.getScheduler().schedule(function () {
                d.emit(AFTER_UPDATE, d);
                if (typeof g.__pcTick === 'function') {
                    try { g.__pcTick(); } catch (e) {}
                }
            }, d, 0, REPEAT_FOREVER, 0, false, 'pcdirector_emit');
            LOG('[BRIDGE] director emitter ready (scheduler driven)');
        } catch (e) {
            LOG('[BRIDGE] director emitter schedule failed: ' + e);
        }
    })();

    /* ------------------------------------------------------------------ *
     * 4) Native globals the JS layer expects
     * ------------------------------------------------------------------ */
    if (typeof g.checkfileisnew !== 'function') {
        g.checkfileisnew = function () { return false; };
    }

    // Android registers a small set of native globals from libcocos2djs.so.
    // setGCParameter drives SpiderMonkey GC tuning there; on this runtime the
    // stock runtime settings are fine, so accept and ignore.
    if (typeof g.setGCParameter !== 'function') {
        g.setGCParameter = function (/* name, value */) { return; };
    }
    if (typeof g.getGCParameter !== 'function') {
        g.getGCParameter = function () { return 0; };
    }
    if (typeof g.forceGC !== 'function') {
        g.forceGC = function () { try { gc(); } catch (e) {} return; };
    }

    /* ------------------------------------------------------------------ *
     * 4b) sys.localStorage -> global localStorage
     *
     * jsb_register_system only creates sys.localStorage; jsb_boot.js never
     * aliases it onto the global object, but every game module reads the bare
     * `localStorage` name. Without this alias the whole save layer is dead:
     * role progress is never persisted and map unlock state comes back empty.
     * ------------------------------------------------------------------ */
    (function () {
        var nativeLS = null;
        try {
            if (typeof sys !== 'undefined' && sys && sys.localStorage) nativeLS = sys.localStorage;
        } catch (e) {}
        if (nativeLS && (typeof g.localStorage === 'undefined' || g.localStorage === null)) {
            g.localStorage = nativeLS;
        }
        var cur = g.localStorage;
        LOG('[LS] native=' + (nativeLS ? 'yes' : 'no') +
            ' global=' + (typeof cur) +
            ' getItem=' + (cur ? typeof cur.getItem : 'n/a') +
            ' setItem=' + (cur ? typeof cur.setItem : 'n/a'));
        // probe a round trip so a silently broken backend shows up here
        try {
            if (cur && typeof cur.setItem === 'function') {
                cur.setItem('__pc_probe', 'ok');
                LOG('[LS] roundtrip=' + cur.getItem('__pc_probe'));
                cur.removeItem('__pc_probe');
            }
        } catch (e) {
            LOG('[LS] roundtrip failed: ' + e);
        }
    })();

    /* ------------------------------------------------------------------ *
     * 4.5) Character switch handed over through a restart intent
     *
     * offlineRestartV130() stores the target role and the request kind in
     * 'offline-restart-intent-v130' before asking the platform to relaunch.
     * The bundle consumes (and removes) that key while it boots, which happens
     * after this file, so it is captured here. pcprobe.js then walks
     * start screen -> role list -> town on its own instead of making the player
     * click the same character twice.
     * ------------------------------------------------------------------ */
    try {
        var curLS = g.localStorage;
        if (curLS && typeof curLS.getItem === 'function') {
            var intentRaw = curLS.getItem('offline-restart-intent-v130');
            if (intentRaw) {
                var intent = JSON.parse(intentRaw);
                if (intent && (intent.kind === 'role' || intent.kind === 'wantedReturn')) {
                    g.__pcAutoHomeRole = intent.roleId;
                    LOG('[RESTART] intent captured, role=' + intent.roleId +
                        ' kind=' + intent.kind);
                }
            }
        }
    } catch (e) { LOG('[RESTART] intent read failed ' + e); }

    /* ------------------------------------------------------------------ *
     * 4.6) ccui.Widget.setState
     *
     * utils.setShader (decompiled from utils.jsc, script 51) starts its
     * ccui.Widget branch with:
     *
     *     node.setState(mat4 === SX__jin.stone);
     *
     * That method existed on the 3.0-era Widget the game was written against
     * and was dropped in 3.6, so here it raises "setState is not a function"
     * and kills the rest of the grey-out path - locked stage icons keep their
     * full-colour art and the whole map reads as unlocked.
     *
     * Widget::setState only ever meant "switch the appearance to disabled".
     * 3.6 does that with Scale9Sprite::setState(State), which swaps in the
     * stock ShaderUIGrayScale material, so forward the call to the widget's
     * virtual renderer and leave the visual to the engine.
     * ------------------------------------------------------------------ */
    (function () {
        try {
            if (typeof ccui === 'undefined' || !ccui || !ccui.Widget) return;
            var proto = ccui.Widget.prototype;
            if (typeof proto.setState === 'function') {
                LOG('[UI] ccui.Widget.setState present');
                return;
            }
            proto.setState = function (isGray) {
                /* State::NORMAL = 0, State::GRAY = 1 */
                var state = isGray ? 1 : 0;
                var vr = null;
                try {
                    vr = (typeof this.getVirtualRenderer === 'function') ?
                        this.getVirtualRenderer() : null;
                } catch (e) {}
                if (vr && typeof vr.setState === 'function') {
                    try { vr.setState(state); } catch (e) {}
                }
            };
            LOG('[UI] ccui.Widget.setState shim installed');
        } catch (e) {
            LOG('[UI] Widget.setState shim failed: ' + e);
        }
    })();

    /* ------------------------------------------------------------------ *
     * 4.7) ccui.Widget touch event constants
     *
     * Scripts written against the 3.0 bindings test the callback type with
     * `event === ccui.Widget.TOUCH_ENDED`. The 3.6 binding drops those static
     * numbers, so the comparison is `2 === undefined` - false for every tap,
     * and handlers that only act on TOUCH_ENDED (map back button, gift config
     * button) silently do nothing. The values match Widget::TouchEventType.
     * ------------------------------------------------------------------ */
    (function () {
        try {
            if (typeof ccui === 'undefined' || !ccui || !ccui.Widget) return;
            var W = ccui.Widget;
            var probe = 'BEGAN=' + W.TOUCH_BEGAN + ' MOVED=' + W.TOUCH_MOVED +
                        ' ENDED=' + W.TOUCH_ENDED + ' CANCELED=' + W.TOUCH_CANCELED;
            var fixed = [];
            if (typeof W.TOUCH_BEGAN !== 'number') { W.TOUCH_BEGAN = 0; fixed.push('BEGAN'); }
            if (typeof W.TOUCH_MOVED !== 'number') { W.TOUCH_MOVED = 1; fixed.push('MOVED'); }
            if (typeof W.TOUCH_ENDED !== 'number') { W.TOUCH_ENDED = 2; fixed.push('ENDED'); }
            if (typeof W.TOUCH_CANCELED !== 'number') { W.TOUCH_CANCELED = 3; fixed.push('CANCELED'); }
            LOG('[UI] touch constants ' + probe + (fixed.length ? (' -> filled ' + fixed.join(',')) : ' (native)'));
        } catch (e) {
            LOG('[UI] touch constants failed: ' + e);
        }
    })();

    /* ------------------------------------------------------------------ *
     * 4.8) Gameplay key remap
     *
     * src/battle/logic/area.jsc switches on `operation.key % 10000`:
     *   D/A move, K jump, J attack, U -> skill slot 3, I -> 4, O -> 5,
     *   L -> 6, H -> 7, Y -> 9, B -> pet, N -> double jump, M -> shapeshift.
     * The requested layout is skill1 on Y plus mount on Space. The portrait in
     * the top-left corner is what mounts the hero
     * (GameBattleUI._onHeadQuanImgExTouchEnded), so Space replays that handler.
     * Patching the prototype keeps the bytecode untouched.
     * ------------------------------------------------------------------ */
    (function () {
        var tries = 0;
        var timer = setInterval(function () {
            if (++tries > 1200) { clearInterval(timer); return; }
            var LA = null;
            try { LA = (typeof g.LogicArea !== 'undefined') ? g.LogicArea :
                        (typeof LogicArea !== 'undefined' ? LogicArea : null); } catch (e) {}
            if (!LA || !LA.prototype) return;
            clearInterval(timer);
            var orig = LA.prototype.operateDeal;
            if (typeof orig !== 'function') {
                LOG('[KEY] operateDeal missing, remap skipped');
                return;
            }
            if (orig.__pcRemap) return;
            var patched = function (op, entity) {
                if (op && typeof op.key === 'number') {
                    var isUp = op.key > 10000;
                    var base = op.key % 10000;
                    if (base === 89) {              /* Y -> skill slot 3 */
                        try { if (entity) entity.operateReleaseSkill(3, isUp); } catch (e) {}
                        return;
                    }
                    if (base === 32) {              /* Space -> mount / dismount */
                        /* Mounting has to stay on the stock path. The portrait
                         * callback is the only place that moves the horse out
                         * of operateDetailInfo into the hero before the
                         * shapeshift key is queued; firing key 77 at a hero
                         * that is not riding yet lands on a hero with no horse
                         * data and does nothing, which is what broke mounting.
                         *
                         * Dismounting is the half that used to fail. The same
                         * callback returns early on !_isCanChangeRide or on an
                         * operateDetailInfo whose horse was cleared, and both
                         * are true for a few seconds after mounting. While the
                         * hero is actually riding (isInShapeshift), skip those
                         * two guards and send the very key the callback would
                         * have sent - 77 through GameBattleUI.addOperation,
                         * the same wrapper a real M press goes through. If the
                         * UI is not reachable, drain the fatigue directly: the
                         * shapeshift update handler restores the hero as soon
                         * as curFatigue hits zero. */
                        if (isUp) return;
                        try {
                            var m = this.manager;
                            /* Never let the lookup itself abort the key: the
                             * mounting path is the stock callback and it must
                             * still run when a shim on the manager throws. */
                            var ui = null;
                            try {
                                ui = (m && typeof m.getBattleUi === 'function') ? m.getBattleUi() : null;
                            } catch (e0) {}
                            if (!ui && this && typeof this.getBattleUi === 'function') {
                                try { ui = this.getBattleUi(); } catch (e1) {}
                            }
                            var ent = entity || null;
                            /* Only look the hero up when the entity handed to
                             * operateDeal is not riding. The mounting path must
                             * not touch anything beyond the stock callback, so
                             * a throwing getOperateEntity can never break it. */
                            if (!ent || ent.isInShapeshift !== true) {
                                try {
                                    var oe = (m && typeof m.getOperateEntity === 'function')
                                        ? m.getOperateEntity() : null;
                                    if (oe && oe.isInShapeshift === true) ent = oe;
                                } catch (e2) {}
                            }
                            var riding = !!(ent && ent.isInShapeshift === true);
                            LOG('[SPACE] riding=' + riding +
                                ' info=' + !!(ent && ent.shapeshiftInfo) +
                                ' only=' + !!(ent && ent.shapeshiftInfo && ent.shapeshiftInfo.onlyShapeshift) +
                                ' canRide=' + (ui ? ui._isCanChangeRide : 'n/a') +
                                ' horse=' + !!(ui && ui.operateDetailInfo && ui.operateDetailInfo.horse));
                            if (riding) {
                                LOG('[SPACE] ride entSame=' + (ent === entity) +
                                    ' id=' + (ent.entityId === undefined ? '?' : ent.entityId) +
                                    ' frame=' + (ent.shapeshiftFrameNum === undefined ? '?' : ent.shapeshiftFrameNum) +
                                    ' now=' + (ent.area && ent.area.curFrameNum !== undefined ? ent.area.curFrameNum : '?') +
                                    ' tick=' + (ent.area && ent.area.tickTime !== undefined ? ent.area.tickTime : '?') +
                                    ' oid=' + (m && typeof m.getOperateId === 'function' ? m.getOperateId() : '?'));
                                if (ui && typeof ui.addOperation === 'function') {
                                    ui.addOperation(77, null);
                                    /* Key 77 is the M key: LogicHero.shapeshift
                                     * only undoes the ride once
                                     * (curFrameNum - shapeshiftFrameNum) *
                                     * tickTime exceeds 3000ms. If that stamp is
                                     * missing the call falls through and simply
                                     * re-mounts, which is exactly the "nothing
                                     * happens" symptom. Verify whether the ride
                                     * really ended and, if not, drain the
                                     * fatigue - the shapeshift update handler
                                     * calls deal() the moment curFatigue is 0.
                                     * Restore it afterwards when even that did
                                     * not work, so the hero is never left in a
                                     * 0-fatigue state that blocks re-mounting. */
                                    setTimeout(function () {
                                        try {
                                            if (ent.isInShapeshift !== true) {
                                                LOG('[SPACE] unmounted by key 77');
                                                return;
                                            }
                                            /* The ride is registered on the
                                             * hero itself: shapeshift() does
                                             * hero.on('reduceHpZero', deal) and
                                             * hero.on('update', updateDeal).
                                             * deal() is the routine that
                                             * actually restores the hero, so
                                             * emitting the very event the hp
                                             * code emits ends the ride without
                                             * depending on the 3s debounce or
                                             * on the fatigue ticking down. */
                                            if (typeof ent.emit === 'function') {
                                                try { ent.emit('reduceHpZero'); }
                                                catch (e5) { LOG('[SPACE] emit failed: ' + e5); }
                                                LOG('[SPACE] emit reduceHpZero, isIn=' + ent.isInShapeshift);
                                                if (ent.isInShapeshift !== true) return;
                                            }
                                            var si = ent.shapeshiftInfo;
                                            if (!si || si.onlyShapeshift) {
                                                LOG('[SPACE] no drain: info=' + !!si +
                                                    ' only=' + !!(si && si.onlyShapeshift));
                                                return;
                                            }
                                            var before = si.curFatigue;
                                            if (typeof ent.addShapeshiftFatigue === 'function') {
                                                ent.addShapeshiftFatigue(-(before || 0));
                                                LOG('[SPACE] drained ' + before + ' -> ' + si.curFatigue);
                                            }
                                            setTimeout(function () {
                                                try {
                                                    LOG('[SPACE] after-drain isIn=' + ent.isInShapeshift +
                                                        ' curF=' + (ent.shapeshiftInfo ? ent.shapeshiftInfo.curFatigue : '-'));
                                                    if (ent.isInShapeshift === true && si &&
                                                        typeof ent.addShapeshiftFatigue === 'function') {
                                                        ent.addShapeshiftFatigue((si.fatigue || 0) - (si.curFatigue || 0));
                                                        LOG('[SPACE] unmount still failed, fatigue restored');
                                                    }
                                                } catch (e4) {}
                                            }, 500);
                                        } catch (e3) { LOG('[SPACE] check failed: ' + e3); }
                                    }, 220);
                                    return;
                                }
                                if (ent.shapeshiftInfo && !ent.shapeshiftInfo.onlyShapeshift &&
                                    typeof ent.addShapeshiftFatigue === 'function') {
                                    ent.addShapeshiftFatigue(-(ent.shapeshiftInfo.curFatigue || 0));
                                    return;
                                }
                            }
                            if (ui && typeof ui._onHeadQuanImgExTouchEnded === 'function') {
                                ui._onHeadQuanImgExTouchEnded(null);
                                return;
                            }
                        } catch (e) { LOG('[SPACE] failed: ' + e); }
                        return;
                    }
                }
                return orig.call(this, op, entity);
            };
            patched.__pcRemap = true;
            LA.prototype.operateDeal = patched;
            LOG('[KEY] remap installed: Y->skill1, Space->mount');
        }, 500);
    })();

    /* ------------------------------------------------------------------ *
     * 4.9) cocostudio Armature my-opacity
     *
     * The shipped libcocos2djs.so is a modified cocos2d-x 3.6: it exports
     * cocostudio::Armature::getMyOpacity/setMyOpacity plus their JSB
     * bindings (js_cocos2dx_studio_Armature_{get,set}MyOpacity). Stock 3.6,
     * which this Win32 build compiles, has neither.
     *
     * src/battle/ui/baseRoleView.jsc BaseRoleView<.update calls both while a
     * dying role fades in/out:
     *
     *   var op = this.entityArmature.entityArmature.getMyOpacity();
     *   if (op == undefined || op < 0) op = 255;
     *   op = Math.min(255, op + dt / 0.8 * 255);
     *   this.entityArmature.entityArmature.setMyOpacity(op);
     *   if (this.entityArmature.chibang)
     *       this.entityArmature.chibang.setMyOpacity(op);
     *
     * Missing method throws every frame, which aborts the rest of update():
     * the action state machine, the time-bar skill bone and the idle probe
     * all stop running for that role, and the dead role never leaves the
     * fade state. Re-implement the pair on the prototype.
     *
     * Semantics recovered from the call sites: value is an int 0..255, kept
     * on the armature and pushed down to every Bone's display render node
     * (that is what actually rasterises; Armature::setOpacity alone paints
     * nothing). Recursion covers nested armatures such as chibang.
     * ------------------------------------------------------------------ */
    (function () {
        var installed = false;
        var tries = 0;

        function pushOpacity(node, alpha, depth) {
            if (!node || depth > 6) return;
            var dic = null;
            try { dic = (typeof node.getBoneDic === 'function') ? node.getBoneDic() : null; } catch (e) {}
            if (!dic) {
                try { if (typeof node.setOpacity === 'function') node.setOpacity(alpha); } catch (e) {}
                return;
            }
            var keys = [];
            try { keys = Object.keys(dic); } catch (e) { return; }
            for (var i = 0; i < keys.length; i++) {
                var bone = dic[keys[i]];
                var disp = null;
                try {
                    disp = (bone && typeof bone.getDisplayRenderNode === 'function')
                        ? bone.getDisplayRenderNode() : null;
                } catch (e) {}
                if (!disp) continue;
                if (typeof disp.getBoneDic === 'function') {
                    pushOpacity(disp, alpha, depth + 1);
                } else {
                    try { if (typeof disp.setOpacity === 'function') disp.setOpacity(alpha); } catch (e) {}
                }
            }
        }

        function install(proto) {
            if (!proto || typeof proto.getMyOpacity === 'function') return false;
            proto.getMyOpacity = function () {
                var v = this.__pcMyOpacity;
                if (typeof v !== 'number' || !isFinite(v)) return 255;
                return v < 0 ? 0 : (v > 255 ? 255 : v);
            };
            proto.setMyOpacity = function (alpha) {
                var a = Number(alpha);
                if (!isFinite(a)) a = 255;
                a = a < 0 ? 0 : (a > 255 ? 255 : (a | 0));
                this.__pcMyOpacity = a;
                pushOpacity(this, a, 0);
            };
            return true;
        }

        function patch() {
            if (installed) return true;
            var A = null, B = null;
            try { A = (typeof ccs !== 'undefined' && ccs) ? ccs.Armature : null; } catch (e) {}
            try { B = (typeof ccs !== 'undefined' && ccs) ? ccs.Bone : null; } catch (e) {}
            if (!A || !A.prototype) return false;

            var a = install(A.prototype);
            var b = B && B.prototype ? install(B.prototype) : false;
            installed = true;
            LOG('[OPACITY] cocostudio opacity shim, Armature=' + (a ? 'installed' : 'native') +
                ' Bone=' + (b ? 'installed' : 'native'));
            return true;
        }

        if (!patch()) {
            var timer = setInterval(function () {
                if (++tries > 1200 || patch()) clearInterval(timer);
            }, 250);
        }
    })();

    /* ------------------------------------------------------------------ *
     * 4.95) Anti-cheat watchdog neutralised
     *
     * src/sendWg.jsc defines the global checkDataFailDeal(mustQuit, desc,
     * isLogin) and its very first statement is
     *
     *     setTimeout(function () { cc.director.end(); }, 3215);
     *
     * unconditionally, before it even looks at its arguments. Every data
     * check in the battle layer calls it when a consistency assertion does
     * not hold (area / hero / skill / manager / gameBattleView all import
     * it), and on this single-player build those assertions misfire: the
     * battle statistics the checks compare against are produced by the
     * offline layer, not by a server. One misfire closes the window 3.2s
     * later, which is the "random crash when entering a stage".
     *
     * Antiwear.jsc adds two more exits: dealAllFileMd53 ends the game when
     * scene.playerHandler.checkVersion is not answered with code 200, and
     * checkFastFailDeal ends it when the client clock outruns the fake
     * server clock by 20%. The version route is answered in offline-base.js;
     * both local watchdogs are disarmed here.
     * ------------------------------------------------------------------ */
    (function () {
        var installed = false;

        /* Both watchdogs bail out when these globals are already true. Set
         * them up front so a hash sweep that starts before sendWg.jsc has
         * finished loading is skipped as well. */
        g.hasCheckFastFailDeal = true;
        g.hasDealAllFileMd5 = true;

        function guardData() {
            if (typeof g.checkDataFailDeal !== 'function') return;
            if (g.checkDataFailDeal.__pcGuard) return;
            var f = function (mustQuit, descS) {
                LOG('[ANTIWEAR] checkDataFailDeal suppressed: ' + String(descS || ''));
            };
            f.__pcGuard = true;
            g.checkDataFailDeal = f;
        }

        function guardFast() {
            if (typeof g.checkFastFailDeal !== 'function') return;
            if (g.checkFastFailDeal.__pcGuard) return;
            var f = function (clientInterval, serverInterval, copyTime) {
                LOG('[ANTIWEAR] checkFastFailDeal suppressed c=' + clientInterval +
                    ' s=' + serverInterval + ' t=' + copyTime);
            };
            f.__pcGuard = true;
            g.checkFastFailDeal = f;
        }

        /* sendWg.jsc runs its whole body through eval(), and its first act is
         * to arm `setTimeout(function () { cc.director.end(); }, 3215)`. The
         * timer is registered before the payload is inspected, so the only
         * way to keep a misfire from closing the window is to refuse an end()
         * whose call stack goes through that eval'd block. A real quit
         * (offlineExitV130) never passes through sourceless code. */
        function guardDirectorEnd() {
            if (typeof cc === 'undefined' || !cc.director) return;
            if (typeof cc.director.end !== 'function') return;
            if (cc.director.end.__pcGuard) return;
            var orig = cc.director.end;
            var f = function () {
                var c = arguments.callee.caller;
                var depth = 0;
                while (c && depth < 5) {
                    var src = '';
                    try { src = String(c); } catch (e) { src = ''; }
                    if (src.indexOf('[sourceless code]') >= 0) {
                        LOG('[ANTIWEAR] blocked eval-armed director.end');
                        return;
                    }
                    try { c = c.caller; } catch (e) { c = null; }
                    depth++;
                }
                return orig.apply(this, arguments);
            };
            f.__pcGuard = true;
            cc.director.end = f;
        }

        function sweep() {
            g.hasCheckFastFailDeal = true;
            g.hasDealAllFileMd5 = true;
            guardData();
            guardFast();
            guardDirectorEnd();
            if (!installed && g.checkDataFailDeal && g.checkDataFailDeal.__pcGuard) {
                installed = true;
                LOG('[ANTIWEAR] guard installed');
            }
        }

        /* Persistent: sendWg.jsc and Antiwear.jsc are re-evaluated when the
         * game reloads its script list, which re-binds the globals and would
         * silently undo a one-shot patch. */
        sweep();
        setInterval(sweep, 100);
    })();

    LOG('[BRIDGE] bridge ready');
})();
