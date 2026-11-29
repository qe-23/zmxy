/* ZM4 PC port - runtime compatibility layer.
 *
 * Loaded after offline-base.js. Two jobs only:
 *
 *   1) Stage grey-out. The client decides locked/unlocked itself and calls
 *      utils.setShader(armature, 'stone') for the ones it considers closed
 *      (see src/castle/selectmap/JambudvipaLayer.jsc). The GLSL is built and
 *      cached correctly, but cocos2d-x 3.6 turned CCNode::setShaderProgram
 *      into an alias of setGLProgram, so the program lands on the Armature
 *      and Bones - objects that never rasterise. The pixels come from
 *      Bone::getDisplayRenderNode(), which keeps the stock material. Mirror
 *      the same program onto the drawable and the stock grey appears.
 *
 *   2) Re-entry after a character switch. Creating a role restarts the JS VM
 *      (see pcbridge.js), so the game boots back to the start screen. Walk
 *      the two clicks again when a restart intent is pending.
 *
 * No colour is invented anywhere: the matrix is SX__jin.stone from utils.jsc.
 */
(function () {
    var G = Function('return this')();

    var RAW = (typeof console !== 'undefined' && console.log) ? console.log : null;
    function LOG(m) {
        try { if (typeof __pcWriteLog === 'function') __pcWriteLog(String(m)); } catch (e) {}
        /* offline-base.js replaces console.log, so RAW only reaches the in-game
         * console. pcbridge captured the native sink before that happened and
         * exposes it as __pcLog; route through it so this file lands in
         * game_<pid>.log like the rest of the bridge. */
        try { if (G.__pcLog) { G.__pcLog(String(m)); return; } } catch (e) {}
        try { if (RAW) RAW(m); } catch (e) {}
    }

    /* ================================================================== *
     * A. Mirror a bound program onto what actually draws
     * ================================================================== */
    /* A JS wrapper can outlive its native node while the battle scene is being
     * torn down. Every native touch on such a node raises
     * "Invalid Native Object" from the jsb layer; a getChildren() walk that
     * keeps descending into one of those is what made the transition into a
     * stage crash intermittently. Gate every hop on the engine validity test
     * the bundle already ships. */
    function nodeAlive(n) {
        if (!n) return false;
        try {
            if (typeof utils !== 'undefined' && utils && typeof utils.isObjectValid === 'function') {
                return utils.isObjectValid(n) !== false;
            }
        } catch (e) { return false; }
        return true;
    }

    /* The bridge exists for one thing only: the locked-stage icons on the
     * world map, whose armatures are named armature_stage* / armature_bigStage*.
     * Everything else must keep the behaviour of the phone build, where
     * setShaderProgram lands on the Armature/Bone and therefore paints nothing.
     * Roles, effects and bullets go through the same two helpers
     * (BaseRoleView.setShader1 -> utils.setShaderArmeture -> setSpriteShader),
     * so without this whitelist a battle-exit 'white' shader ends up on the
     * pixels and the hero turns solid white. */
    var STAGE_ICON_RE = /^armature_(stage|bigStage)/;

    function belongsToStageIcon(n) {
        var cur = n, d = 0;
        while (cur && d < 8) {
            if (!nodeAlive(cur)) return false;
            var nm = '';
            try { nm = cur.getName ? (cur.getName() || '') : ''; } catch (e) { nm = ''; }
            if (nm && STAGE_ICON_RE.test(nm)) return true;
            try { cur = cur.getParent ? cur.getParent() : null; } catch (e) { cur = null; }
            d++;
        }
        return false;
    }

    function applyProgramToArmature(a, prog, depth) {
        if (!a || !prog || depth > 4) return 0;
        if (!nodeAlive(a)) return 0;
        var dic = null;
        try { dic = a.getBoneDic ? a.getBoneDic() : null; } catch (e) {}
        if (!dic) return 0;

        var keys = [];
        try { keys = Object.keys(dic); } catch (e) { return 0; }

        var n = 0;
        for (var i = 0; i < keys.length; i++) {
            var bone = dic[keys[i]];
            var disp = null;
            if (!nodeAlive(bone)) continue;
            try {
                disp = bone && bone.getDisplayRenderNode ? bone.getDisplayRenderNode() : null;
            } catch (e) {}
            if (!disp || !nodeAlive(disp)) continue;
            try {
                if (typeof disp.getBoneDic === 'function') {
                    n += applyProgramToArmature(disp, prog, depth + 1);
                } else if (typeof disp.setShaderProgram === 'function') {
                    disp.setShaderProgram(prog);
                    ++n;
                }
            } catch (e) {}
        }
        return n;
    }

    /* Same thing but resolved from the node's own recorded decision. Used by
     * the watchdog: a skinned icon swaps its display while the animation
     * runs, and a fresh display starts on the stock program. utils.setShader
     * short-circuits when the value did not change, so without this the grey
     * would silently drop off the next frame. */
    function applyRecordedShader(a, depth) {
        if (!a || depth > 3) return 0;
        if (!belongsToStageIcon(a)) return 0;
        var name = '';
        try { name = a.__setShaderName__ || ''; } catch (e) {}
        if (!name || name === 'none') return 0;
        var prog = null;
        try { prog = cc.shaderCache.getProgram(name); } catch (e) {}
        if (!prog) return 0;
        return applyProgramToArmature(a, prog, 0);
    }

    function sweepArmatures(node, depth, acc) {
        if (!node || depth > 7) return;
        if (!nodeAlive(node)) return;
        var nm = '';
        try { nm = node.getName ? (node.getName() || '') : ''; } catch (e) { return; }
        if (/^armature_(stage|bigStage)/.test(nm)) {
            var name = '';
            try { name = node.__setShaderName__ || ''; } catch (e) {}
            if (name) acc.push([nm, name, node]);
        }
        var kids = [];
        try { kids = node.getChildren() || []; } catch (e) { return; }
        for (var i = 0; i < kids.length; i++) sweepArmatures(kids[i], depth + 1, acc);
    }

    /* The stage icons only live in the map / town scenes. Walking the tree
     * while a battle scene is being built or destroyed is what produced
     * "js_cocos2dx_Node_getParent : Invalid Native Object"; the battle scene
     * never carries armature_stage*, so skip it entirely. Also hold off for a
     * moment after every scene swap, when the old tree is still being
     * released. */
    var lastSceneName = null;
    var lastSceneAt = 0;

    function sceneName() {
        try {
            if (typeof gameSceneManager !== 'undefined' && gameSceneManager) {
                return String(gameSceneManager._gCurrentSceneName || '');
            }
        } catch (e) {}
        return '';
    }

    function inBattleScene() {
        try {
            if (typeof gameSceneManager !== 'undefined' && gameSceneManager && gameSceneManager.gSceneName) {
                return gameSceneManager._gCurrentSceneName === gameSceneManager.gSceneName.GAME_BATTLE_SCENE;
            }
        } catch (e) {}
        return false;
    }

    var shaderReported = '';
    function enforceStageShaders() {
        var now = Date.now ? Date.now() : (new Date()).getTime();
        var cur = sceneName();
        if (cur !== lastSceneName) {
            lastSceneName = cur;
            lastSceneAt = now;
            shaderReported = '';
            return;
        }
        if (now - lastSceneAt < 1500) return;
        if (inBattleScene()) return;

        var sc = null;
        try { sc = cc.director.getRunningScene(); } catch (e) { return; }
        if (!sc || !nodeAlive(sc)) return;
        var acc = [];
        try { sweepArmatures(sc, 0, acc); } catch (e) { return; }
        if (!acc.length) return;

        var summary = [];
        for (var i = 0; i < acc.length; i++) {
            var n = 0;
            try { n = applyRecordedShader(acc[i][2], 0); } catch (e) {}
            summary.push(acc[i][0] + ':' + acc[i][1] + ':' + n);
        }
        var sig = summary.join(' ');
        if (sig !== shaderReported) {
            shaderReported = sig;
            LOG('[STAGESHADER] ' + sig);
        }
    }

    /* ================================================================== *
     * B. Preserve the binding utils.setShader just made
     * ================================================================== */
    var shaderHooked = false;
    function hookSetShader() {
        if (shaderHooked) return;
        var u = G.utils;
        if (!u || typeof u.setSpriteShader !== 'function') return;
        shaderHooked = true;

        var oss = u.setSpriteShader;
        var bound = 0;
        u.setSpriteShader = function (sprite, vec4, name) {
            var r = oss.apply(this, arguments);

            /* 'none' is the restore call. getProgram('none') does not return
             * null on this build, so binding it would paint the stock
             * material over every bone. Leave the restore path alone. */
            if (!name || name === 'none') return r;

            /* Never touch a battle scene: that is where BaseRoleView asks for
             * 'white' while the exit animation runs, and the settlement layer
             * keeps the scene alive underneath. Mirroring the program there is
             * exactly the solid-white hero and effect in the bug report. */
            if (inBattleScene()) return r;
            if (!sprite || !nodeAlive(sprite)) return r;
            if (!belongsToStageIcon(sprite)) return r;

            var prog = null;
            try { prog = cc.shaderCache.getProgram(name); } catch (e) {}
            if (!prog || !sprite || !nodeAlive(sprite)) return r;

            var n = 0;
            try {
                if (typeof sprite.getBoneDic === 'function') {
                    n = applyProgramToArmature(sprite, prog, 0);
                } else if (typeof sprite.getDisplayRenderNode === 'function') {
                    var disp = sprite.getDisplayRenderNode();
                    if (disp && disp !== sprite && typeof disp.setShaderProgram === 'function') {
                        disp.setShaderProgram(prog);
                        n = 1;
                    }
                }
            } catch (e) { LOG('[SHADER!] display bind failed: ' + e); }

            if (n && bound < 6) {
                ++bound;
                LOG('[SHADER] ' + name + ' -> ' + n + ' display node(s)');
            }
            return r;
        };
        LOG('[SHADER] stage material bridge installed');
    }

    /* ================================================================== *
     * C. Walk to town after a VM restart
     *
     * Creating a role restarts the JS VM, so the game boots from the start
     * screen again. pcbridge.js captured the pending intent as
     * g.__pcAutoHomeRole; replay the two clicks so the player lands where the
     * Android build would have put them.
     * ================================================================== */
    var autoStep = 0;
    function autoAdvance() {
        if (!G.__pcAutoHomeRole || autoStep >= 2) return;
        var sc = null;
        try { sc = cc.director.getRunningScene(); } catch (e) { return; }
        if (!sc) return;

        try {
            if (sc.selectRole && typeof sc.selectRole.beganGame === 'function') {
                autoStep = 2;
                LOG('[AUTO] role list -> town, role=' + G.__pcAutoHomeRole);
                try { sc.selectRole.beganGame(); }
                catch (e) { LOG('[AUTO] beganGame failed ' + e); }
                return;
            }

            if (autoStep === 0) {
                var layer = null, kids = [];
                try { kids = sc.getChildren(); } catch (e) {}
                for (var i = 0; i < kids.length; i++) {
                    if (kids[i] && typeof kids[i]._onLoginButtonTouchEnded === 'function') {
                        layer = kids[i];
                        break;
                    }
                }
                if (layer) {
                    autoStep = 1;
                    LOG('[AUTO] start screen -> role list');
                    var ended = (typeof ccui !== 'undefined' && ccui.Widget &&
                                 typeof ccui.Widget.TOUCH_ENDED === 'number')
                        ? ccui.Widget.TOUCH_ENDED : 2;
                    try { layer._onLoginButtonTouchEnded(layer, ended); }
                    catch (e) { LOG('[AUTO] start screen failed ' + e); }
                }
            }
        } catch (e) { LOG('[AUTO] ' + e); }
    }

    /* ================================================================== *
     * D. Schedule
     * ================================================================== */
    var tickCount = 0;
    function tick() {
        ++tickCount;
        if (!shaderHooked) hookSetShader();
        autoAdvance();
        if (tickCount % 8 === 0) enforceStageShaders();
    }

    if (typeof setInterval === 'function') setInterval(tick, 500);

    LOG('[PROBE] ready');
})();
