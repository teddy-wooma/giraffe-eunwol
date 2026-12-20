const AdmZip                = require('adm-zip')
const child_process         = require('child_process')
const crypto                = require('crypto')
const fs                    = require('fs-extra')
const { LoggerUtil }        = require('helios-core')
const { getMojangOS, isLibraryCompatible, mcVersionAtLeast }  = require('helios-core/common')
const { Type }              = require('helios-distribution-types')
const os                    = require('os')
const path                  = require('path')

const ConfigManager            = require('./configmanager')

const logger = LoggerUtil.getLogger('ProcessBuilder')

// Brand reported to the game through -Dminecraft.launcher.brand (and used for
// the macOS dock name). Purely cosmetic.
const LAUNCHER_BRAND = 'Eunwol-Launcher'
const LAUNCHER_DOCK_NAME = '은월 런처'


const DEFAULT_GAME_OPTIONS = {
    lang: 'ko_kr',
    guiScale: '2',
    renderDistance: '12',
    simulationDistance: '12',
    'key_key.attack': 'key.mouse.left',
    'key_key.use': 'key.mouse.right',
    'key_key.forward': 'key.keyboard.w',
    'key_key.left': 'key.keyboard.a',
    'key_key.back': 'key.keyboard.s',
    'key_key.right': 'key.keyboard.d',
    'key_key.jump': 'key.keyboard.space',
    'key_key.sneak': 'key.keyboard.left.shift',
    'key_key.sprint': 'key.keyboard.left.control',
    'key_key.drop': 'key.keyboard.q',
    'key_key.inventory': 'key.keyboard.e',
    'key_key.chat': 'key.keyboard.t',
    'key_key.playerlist': 'key.keyboard.tab',
    'key_key.pickItem': 'key.mouse.middle',
    'key_key.command': 'key.keyboard.slash',
    'key_key.friends': 'key.keyboard.o',
    'key_key.socialInteractions': 'key.keyboard.p',
    'key_key.toggleGui': 'key.keyboard.f1',
    'key_key.toggleSpectatorShaderEffects': 'key.keyboard.f4',
    'key_key.screenshot': 'key.keyboard.f2',
    'key_key.togglePerspective': 'key.keyboard.f5',
    'key_key.smoothCamera': 'key.keyboard.unknown',
    'key_key.fullscreen': 'key.keyboard.f11',
    'key_key.spectatorOutlines': 'key.keyboard.unknown',
    'key_key.spectatorHotbar': 'key.mouse.middle',
    'key_key.swapOffhand': 'key.keyboard.f',
    'key_key.saveToolbarActivator': 'key.keyboard.c',
    'key_key.loadToolbarActivator': 'key.keyboard.x',
    'key_key.advancements': 'key.keyboard.l',
    'key_key.quickActions': 'key.keyboard.g',
    'key_key.debug.overlay': 'key.keyboard.f3',
    'key_key.debug.modifier': 'key.keyboard.f3',
    'key_key.hotbar.1': 'key.keyboard.1',
    'key_key.hotbar.2': 'key.keyboard.2',
    'key_key.hotbar.3': 'key.keyboard.3',
    'key_key.hotbar.4': 'key.keyboard.4',
    'key_key.hotbar.5': 'key.keyboard.5',
    'key_key.hotbar.6': 'key.keyboard.6',
    'key_key.hotbar.7': 'key.keyboard.7',
    'key_key.hotbar.8': 'key.keyboard.8',
    'key_key.hotbar.9': 'key.keyboard.9',
    'key_key.debug.reloadChunk': 'key.keyboard.a',
    'key_key.debug.showHitboxes': 'key.keyboard.b',
    'key_key.debug.clearChat': 'key.keyboard.d',
    'key_key.debug.crash': 'key.keyboard.c',
    'key_key.debug.showChunkBorders': 'key.keyboard.g',
    'key_key.debug.showAdvancedTooltips': 'key.keyboard.h',
    'key_key.debug.copyRecreateCommand': 'key.keyboard.i',
    'key_key.debug.spectate': 'key.keyboard.n',
    'key_key.debug.switchGameMode': 'key.keyboard.f4',
    'key_key.debug.debugOptions': 'key.keyboard.f6',
    'key_key.debug.focusPause': 'key.keyboard.p',
    'key_key.debug.dumpDynamicTextures': 'key.keyboard.s',
    'key_key.debug.reloadResourcePacks': 'key.keyboard.t',
    'key_key.debug.profiling': 'key.keyboard.l',
    'key_key.debug.copyLocation': 'key.keyboard.c',
    'key_key.debug.dumpVersion': 'key.keyboard.v',
    'key_key.debug.profilingChart': 'key.keyboard.1',
    'key_key.debug.fpsCharts': 'key.keyboard.2',
    'key_key.debug.networkCharts': 'key.keyboard.3',
    'key_key.debug.lightmapTexture': 'key.keyboard.4',
    'key_key.aquaticlog.config': 'key.keyboard.k',
    'key_key.autorun.toggle': 'key.keyboard.v',
    'key_key.commandkeys.main.edit': 'key.keyboard.k',
    'key_key.entityculling.toggle': 'key.keyboard.unknown',
    'key_key.entityculling.toggleBoxes': 'key.keyboard.unknown',
    'key_key.gfactionbar.editor': 'key.keyboard.f7',
    'key_key.modmenu.open_menu': 'key.keyboard.unknown',
    'key_gui.xaero_zoom_in': 'key.keyboard.unknown',
    'key_gui.xaero_zoom_out': 'key.keyboard.unknown',
    'key_gui.xaero_new_waypoint': 'key.keyboard.b',
    'key_gui.xaero_waypoints_key': 'key.keyboard.u',
    'key_gui.xaero_enlarge_map': 'key.keyboard.z',
    'key_gui.xaero_toggle_map': 'key.keyboard.unknown',
    'key_gui.xaero_toggle_waypoints': 'key.keyboard.unknown',
    'key_gui.xaero_toggle_map_waypoints': 'key.keyboard.unknown',
    'key_gui.xaero_toggle_slime': 'key.keyboard.unknown',
    'key_gui.xaero_toggle_grid': 'key.keyboard.unknown',
    'key_gui.xaero_instant_waypoint': 'key.keyboard.keypad.add',
    'key_gui.xaero_switch_waypoint_set': 'key.keyboard.unknown',
    'key_gui.xaero_display_all_sets': 'key.keyboard.unknown',
    'key_gui.xaero_toggle_light_overlay': 'key.keyboard.unknown',
    'key_gui.xaero_toggle_entity_radar': 'key.keyboard.unknown',
    'key_gui.xaero_reverse_entity_radar': 'key.keyboard.unknown',
    'key_gui.xaero_toggle_manual_cave_mode': 'key.keyboard.unknown',
    'key_gui.xaero_alternative_list_players': 'key.keyboard.unknown',
    'key_gui.xaero_toggle_tracked_players_on_map': 'key.keyboard.unknown',
    'key_gui.xaero_toggle_tracked_players_in_world': 'key.keyboard.unknown',
    'key_gui.xaero_toggle_pac_chunk_claims': 'key.keyboard.unknown',
    'key_gui.xaero_minimap_settings': 'key.keyboard.y',
    'key_gui.xaero_minimap_server_profiles': 'key.keyboard.unknown',
    'key_gui.xaero_open_map': 'key.keyboard.m',
    'key_gui.xaero_open_settings': 'key.keyboard.right.bracket',
    'key_gui.xaero_world_map_server_settings': 'key.keyboard.unknown',
    'key_gui.xaero_map_zoom_in': 'key.keyboard.unknown',
    'key_gui.xaero_map_zoom_out': 'key.keyboard.unknown',
    'key_gui.xaero_quick_confirm': 'key.keyboard.right.shift',
    'key_gui.xaero_toggle_dimension': 'key.keyboard.unknown',
    'key_iris.keybind.reload': 'key.keyboard.r',
    'key_iris.keybind.toggleShaders': 'key.keyboard.k',
    'key_iris.keybind.shaderPackSelection': 'key.keyboard.i',
    'key_iris.keybind.wireframe': 'key.keyboard.unknown'
}


class ProcessBuilder {

    constructor(distroServer, vanillaManifest, modManifest, authUser, launcherVersion, instanceDir, modToken, modRefreshToken, apiBaseUrl, secureModsDir){
        this.gameDir = instanceDir || path.join(ConfigManager.getInstanceDirectory(), distroServer.rawServer.id)
        this.commonDir = ConfigManager.getCommonDirectory()
        this.server = distroServer
        this.vanillaManifest = vanillaManifest
        this.modManifest = modManifest
        this.authUser = authUser
        this.launcherVersion = launcherVersion
        this.modToken = modToken || null
        this.modRefreshToken = modRefreshToken || null
        this.apiBaseUrl = apiBaseUrl || null
        this.secureModsDir = secureModsDir || null
        this.forgeModListFile = path.join(this.gameDir, 'forgeMods.list')
        this.fmlDir = path.join(this.gameDir, 'forgeModList.json')
        this.llDir = path.join(this.gameDir, 'liteloaderModList.json')
        this.libPath = path.join(this.commonDir, 'libraries')

        this.usingLiteLoader = false
        this.usingFabricLoader = false
        this.llPath = null
    }


    enableResourcePacks(packs){
        if(packs.length === 0){
            return
        }

        fs.ensureDirSync(this.gameDir)

        const optionsPath = path.join(this.gameDir, 'options.txt')
        let lines = []
        if(fs.existsSync(optionsPath)){
            try {
                lines = fs.readFileSync(optionsPath, 'utf8').split(/\r?\n/)
            } catch (err) {
                logger.warn('options.txt 를 읽지 못했습니다.', err)
                return
            }
        }

        const key = 'resourcePacks'
        const index = lines.findIndex(line => line.startsWith(`${key}:`))

        let current = []
        if(index >= 0){
            try {
                const parsed = JSON.parse(lines[index].slice(key.length + 1))
                if(Array.isArray(parsed)){
                    current = parsed
                }
            } catch (_err) {
                current = []
            }
        }

        // 우리가 관리하는 팩은 항상 이 순서로, 목록 맨 뒤에 둡니다.
        // 마인크래프트는 뒤에 있는 팩을 더 높은 우선순위로 봅니다.
        const others = current.filter(pack => !packs.includes(pack))
        const ordered = [...others, ...packs]
        if(JSON.stringify(ordered) === JSON.stringify(current)){
            return
        }
        current = ordered

        const value = `${key}:${JSON.stringify(current)}`
        if(index >= 0){
            lines[index] = value
        } else {
            while(lines.length > 0 && lines[lines.length - 1].trim() === ''){
                lines.pop()
            }
            lines.push(value)
        }

        try {
            fs.writeFileSync(optionsPath, lines.join('\n') + '\n', 'utf8')
            logger.info(`리소스팩을 켰습니다: ${packs.join(', ')}`)
        } catch (err) {
            logger.warn('options.txt 를 쓰지 못했습니다.', err)
        }
    }


    applyDefaultGameOptions(){
        const optionsPath = path.join(this.gameDir, 'options.txt')

        // 런처에서 고른 언어를 클라이언트 언어로 맞춥니다.
        // 게임 안에서 언어를 바꿔도 다음 실행 때 다시 이 값으로 돌아옵니다.
        const options = Object.assign({}, DEFAULT_GAME_OPTIONS)
        try {
            const selected = ConfigManager.getLanguage()
            if(selected){
                options.lang = require('./langloader').toMinecraftLocale(selected)
            }
        } catch (err) {
            logger.warn('언어 설정을 읽지 못해 기본값을 사용합니다.', err)
        }

        let lines = []

        if(fs.existsSync(optionsPath)){
            try {
                lines = fs.readFileSync(optionsPath, 'utf8').split(/\r?\n/)
            } catch (err) {
                logger.warn('options.txt 를 읽지 못해 기본 설정을 건너뜁니다.', err)
                return
            }
        }

        const present = new Set()
        for(const line of lines){
            const separator = line.indexOf(':')
            if(separator > 0){
                present.add(line.slice(0, separator))
            }
        }

        const applied = []


        // 전용 게임 폴더를 새 사용자로 인식해 표시하는 기본 튜토리얼을 끕니다.
        // 기존 설치에서 진행 중이던 튜토리얼도 다음 실행 전에 완료 상태로 맞춥니다.
        const managedOptions = {
            lang: options.lang,
            tutorialStep: 'none',
            joinedFirstServer: 'true'
        }
        for(const [key, value] of Object.entries(managedOptions)){
            const wanted = `${key}:${value}`
            const index = lines.findIndex(line => line.startsWith(`${key}:`))
            if(index >= 0){
                if(lines[index] !== wanted){
                    lines[index] = wanted
                    applied.push(`${key}=${value}`)
                }
            } else {
                lines.push(wanted)
                applied.push(`${key}=${value}`)
            }
        }

        // 나머지 기본값은 없는 항목만 추가합니다. 플레이어가 바꾼 값은 건드리지 않습니다.
        const missing = Object.entries(options).filter(([key]) => key !== 'lang' && !present.has(key))
        missing.forEach(([key, value]) => applied.push(`${key}=${value}`))

        if(missing.length === 0 && applied.length === 0){
            return
        }

        if(missing.length > 0){
            while(lines.length > 0 && lines[lines.length - 1].trim() === ''){
                lines.pop()
            }
            missing.forEach(([key, value]) => lines.push(`${key}:${value}`))
        }

        try {
            fs.writeFileSync(optionsPath, lines.join('\n') + '\n', 'utf8')
            logger.info(`게임 설정을 적용했습니다: ${applied.join(', ')}`)
        } catch (err) {
            logger.warn('options.txt 를 쓰지 못했습니다.', err)
        }
    }


    build(){
        fs.ensureDirSync(this.gameDir)
        this.applyDefaultGameOptions()
        const resourcePacks = this.server.modules
            .filter(mdl => mdl.rawModule.type === Type.File)
            .map(mdl => mdl.rawModule.artifact && mdl.rawModule.artifact.path)
            .filter(packPath => typeof packPath === 'string' && packPath.startsWith('resourcepacks/'))
            .map(packPath => 'file/' + path.basename(packPath))
        this.enableResourcePacks(resourcePacks)
        const tempNativePath = path.join(os.tmpdir(), ConfigManager.getTempNativeFolder(), crypto.pseudoRandomBytes(16).toString('hex'))
        process.throwDeprecation = true
        this.setupLiteLoader()
        logger.info('Using liteloader:', this.usingLiteLoader)
        this.usingFabricLoader = this.server.modules.some(mdl => mdl.rawModule.type === Type.Fabric)
        logger.info('Using fabric loader:', this.usingFabricLoader)
        // 모드가 없는 클린 프로필에서는 저장된 모드 설정이 없을 수 있습니다.
        const serverModConfig = ConfigManager.getModConfiguration(this.server.rawServer.id)
        const modObj = this.resolveModConfiguration(serverModConfig && serverModConfig.mods ? serverModConfig.mods : {}, this.server.modules)


        if(!mcVersionAtLeast('1.13', this.server.rawServer.minecraftVersion)){
            this.constructJSONModList('forge', modObj.fMods, true)
            if(this.usingLiteLoader){
                this.constructJSONModList('liteloader', modObj.lMods, true)
            }
        }

        const uberModArr = modObj.fMods.concat(modObj.lMods)
        let args = this.constructJVMArguments(uberModArr, tempNativePath)

        if(mcVersionAtLeast('1.13', this.server.rawServer.minecraftVersion)){

            args = args.concat(this.constructModList(modObj.fMods))
        }


        const loggableArgs = [...args]
        loggableArgs[loggableArgs.findIndex(x => x === this.authUser.accessToken)] = '**********'

        logger.info('Launch Arguments:', loggableArgs)

        // ---- 진단 로그: 실행 직전 상태를 전부 남깁니다 ----
        const javaExecPath = ConfigManager.getJavaExecutable(this.server.rawServer.id)
        const javaExists = javaExecPath != null && javaExecPath.length > 0 && fs.existsSync(javaExecPath)
        pbLogSection('게임 실행 준비')
        pbLog('EXEC', 'Java 실행 파일 : ' + javaExecPath)
        pbLog('EXEC', 'Java 존재 여부 : ' + (javaExists ? 'O 있음' : 'X 없음  ← 이게 실행 실패의 원인입니다'))
        pbLog('EXEC', '게임 폴더      : ' + this.gameDir + '  (존재: ' + fs.existsSync(this.gameDir) + ')')
        pbLog('EXEC', 'detached 실행  : ' + ConfigManager.getLaunchDetached())
        pbLog('EXEC', '네이티브 임시  : ' + tempNativePath)
        pbLog('EXEC', '인자 ' + loggableArgs.length + '개:')
        // 토큰·UUID 는 로그에 남기지 않습니다. (로그를 공유/업로드해도 안전하도록)
        pbSanitizeArgs(loggableArgs).forEach((a, i) => pbLog('ARGS', '  [' + i + '] ' + a))

        const env = { ...process.env }
        if(this.modToken){ env.EUNWOL_MOD_TOKEN = this.modToken; env.EUNWOL_TRADE_TOKEN = this.modToken }
        if(this.launcherVersion){ env.EUNWOL_LAUNCHER_VERSION = this.launcherVersion }
        if(this.modRefreshToken){ env.EUNWOL_MOD_REFRESH = this.modRefreshToken }
        if(this.apiBaseUrl){ env.EUNWOL_API_URL = this.apiBaseUrl }

        const child = child_process.spawn(javaExecPath, args, {
            cwd: this.gameDir,
            env,
            detached: ConfigManager.getLaunchDetached()
        })

        pbLog('EXEC', 'spawn 호출됨 — pid ' + child.pid)

        if(ConfigManager.getLaunchDetached()){
            child.unref()
            pbLog('EXEC', 'detached 이므로 unref 했습니다.')
        }

        // 이 핸들러가 없으면 Java 경로가 틀렸을 때 조용히 실패합니다.
        // 처리되지 않은 'error' 는 렌더러에서 예외로 터지고 화면에는 아무 변화가 없습니다.
        child.on('error', (err) => {
            pbLogSection('게임 실행 실패')
            pbLog('ERROR', '게임 프로세스를 시작하지 못했습니다: ' + (err && err.message ? err.message : String(err)))
            pbLog('ERROR', '오류 코드 : ' + (err && err.code))
            pbLog('ERROR', '경로      : ' + (err && err.path))
            if (err && err.code === 'ENOENT') {
                pbLog('ERROR', '→ Java 실행 파일을 찾을 수 없습니다. 런처 설정의 Java 경로를 확인하세요.')
            } else if (err && err.code === 'EACCES') {
                pbLog('ERROR', '→ 실행 권한이 없습니다. 백신이 차단했을 수 있습니다.')
            } else if (err && err.code === 'UNKNOWN') {
                pbLog('ERROR', '→ 알 수 없는 오류입니다. Java 경로에 한글/특수문자가 있는지 확인하세요.')
            }
            pbLog('ERROR', '스택: ' + (err && err.stack ? err.stack : '(없음)'))
        })

        child.stdout.setEncoding('utf8')
        child.stderr.setEncoding('utf8')

        child.stdout.on('data', (data) => {
            data.trim().split('\n').forEach(x => {
                console.log('\x1b[32m[Minecraft]\x1b[0m ' + x)
                pbLog('GAME-OUT', x)
            })
        })

        child.stderr.on('data', (data) => {
            data.trim().split('\n').forEach(x => {
                console.log('\x1b[31m[Minecraft]\x1b[0m ' + x)
                pbLog('GAME-ERR', x)
            })
        })

        const pbLaunchStart = Date.now()
        child.on('close', (code, signal) => {
            const secs = ((Date.now() - pbLaunchStart) / 1000).toFixed(1)
            pbLogSection('게임 종료')
            pbLog('EXIT', '종료 코드 : ' + code + '   신호 : ' + signal + '   실행 시간 : ' + secs + '초')
            if (code !== 0) {
                pbLog('EXIT', '→ 비정상 종료입니다. 게임 로그 마지막 부분을 아래에 붙입니다.')
            }
            pbLogGameLogTail(this.gameDir)
            logger.info('Exited with code', code)
            fs.remove(tempNativePath, (err) => {
                if(err){
                    logger.warn('Error while deleting temp dir', err)
                } else {
                    logger.info('Temp dir deleted successfully.')
                }
            })
        })

        return child
    }


    static getClasspathSeparator() {
        return process.platform === 'win32' ? ';' : ':'
    }


    static isModEnabled(modCfg, required = null){
        return modCfg != null ? ((typeof modCfg === 'boolean' && modCfg) || (typeof modCfg === 'object' && (typeof modCfg.value !== 'undefined' ? modCfg.value : true))) : required != null ? required.def : true
    }


    setupLiteLoader(){
        for(let ll of this.server.modules){
            if(ll.rawModule.type === Type.LiteLoader){
                if(!ll.getRequired().value){
                    const modCfg = ConfigManager.getModConfiguration(this.server.rawServer.id).mods
                    if(ProcessBuilder.isModEnabled(modCfg[ll.getVersionlessMavenIdentifier()], ll.getRequired())){
                        if(fs.existsSync(ll.getPath())){
                            this.usingLiteLoader = true
                            this.llPath = ll.getPath()
                        }
                    }
                } else {
                    if(fs.existsSync(ll.getPath())){
                        this.usingLiteLoader = true
                        this.llPath = ll.getPath()
                    }
                }
            }
        }
    }


    resolveModConfiguration(modCfg, mdls){
        let fMods = []
        let lMods = []

        for(let mdl of mdls){
            const type = mdl.rawModule.type
            if(type === Type.ForgeMod || type === Type.LiteMod || type === Type.LiteLoader || type === Type.FabricMod){
                const o = !mdl.getRequired().value
                const e = ProcessBuilder.isModEnabled(modCfg[mdl.getVersionlessMavenIdentifier()], mdl.getRequired())
                if(!o || (o && e)){
                    if(mdl.subModules.length > 0){
                        const v = this.resolveModConfiguration(modCfg[mdl.getVersionlessMavenIdentifier()].mods, mdl.subModules)
                        fMods = fMods.concat(v.fMods)
                        lMods = lMods.concat(v.lMods)
                        if(type === Type.LiteLoader){
                            continue
                        }
                    }
                    if(type === Type.ForgeMod || type === Type.FabricMod){
                        fMods.push(mdl)
                    } else {
                        lMods.push(mdl)
                    }
                }
            }
        }

        return {
            fMods,
            lMods
        }
    }

    _lteMinorVersion(version) {
        return Number(this.modManifest.id.split('-')[0].split('.')[1]) <= Number(version)
    }


    _requiresAbsolute(){
        try {
            if(this._lteMinorVersion(9)) {
                return false
            }
            const ver = this.modManifest.id.split('-')[2]
            const pts = ver.split('.')
            const min = [14, 23, 3, 2655]
            for(let i=0; i<pts.length; i++){
                const parsed = Number.parseInt(pts[i])
                if(parsed < min[i]){
                    return false
                } else if(parsed > min[i]){
                    return true
                }
            }
        } catch (_err) { /* 선택 사항이므로 무시합니다. */ }




        return true
    }


    constructJSONModList(type, mods, save = false){
        const modList = {
            repositoryRoot: ((type === 'forge' && this._requiresAbsolute()) ? 'absolute:' : '') + path.join(this.commonDir, 'modstore')
        }

        const ids = []
        if(type === 'forge'){
            for(let mod of mods){
                ids.push(mod.getExtensionlessMavenIdentifier())
            }
        } else {
            for(let mod of mods){
                ids.push(mod.getMavenIdentifier())
            }
        }
        modList.modRef = ids

        if(save){
            const json = JSON.stringify(modList, null, 4)
            fs.writeFileSync(type === 'forge' ? this.fmlDir : this.llDir, json, 'UTF-8')
        }

        return modList
    }


    constructModList(mods) {
        let selectedMods = mods
        // Dawn은 런처 설정에서 선택적으로 끌 수 있다. 기본값은 활성화.
        // EUNWOL_NO_DAWN=1은 개발/테스트용 강제 비활성화로 계속 지원한다.
        const dawnDisabled = process.env.EUNWOL_NO_DAWN === '1'
            || (typeof ConfigManager !== 'undefined' && ConfigManager.getDawnEnabled && !ConfigManager.getDawnEnabled())
        if (dawnDisabled) {
            selectedMods = mods.filter((mod) => {
                const value = this.usingFabricLoader ? mod.getPath() : mod.getExtensionlessMavenIdentifier()
                return !/[\\/]generated[\\/]dawn[\\/]/i.test(String(value))
            })
        }
        const writeBuffer = selectedMods.map(mod => {
            return this.usingFabricLoader ? mod.getPath() : mod.getExtensionlessMavenIdentifier()
        }).join('\n')

        if(writeBuffer) {
            fs.writeFileSync(this.forgeModListFile, writeBuffer, 'UTF-8')
            return this.usingFabricLoader ? [
                '--fabric.addMods',
                `@${this.forgeModListFile}`
            ] : [
                '--fml.mavenRoots',
                path.join('..', '..', 'common', 'modstore'),
                '--fml.modLists',
                this.forgeModListFile
            ]
        } else {
            return []
        }

    }

    _processAutoConnectArg(args){
        if(ConfigManager.getAutoConnect() && this.server.rawServer.autoconnect){
            if(mcVersionAtLeast('1.20', this.server.rawServer.minecraftVersion)){
                args.push('--quickPlayMultiplayer')
                args.push(`${this.server.hostname}:${this.server.port}`)
            } else {
                args.push('--server')
                args.push(this.server.hostname)
                args.push('--port')
                args.push(this.server.port)
            }
        }
    }


    constructJVMArguments(mods, tempNativePath){
        if(mcVersionAtLeast('1.13', this.server.rawServer.minecraftVersion)){
            return this._constructJVMArguments113(mods, tempNativePath)
        } else {
            return this._constructJVMArguments112(mods, tempNativePath)
        }
    }


    _constructJVMArguments112(mods, tempNativePath){

        let args = []


        if(this.secureModsDir != null){
            const secureList = Array.isArray(this.secureModsDir) ? this.secureModsDir : [this.secureModsDir]
            if(secureList.length > 0) args.push('-Dfabric.addMods=' + secureList.join(path.delimiter))
        }
        args.push('-cp')
        args.push(this.classpathArg(mods, tempNativePath).join(ProcessBuilder.getClasspathSeparator()))


        if(process.platform === 'darwin'){
            args.push(`-Xdock:name=${LAUNCHER_DOCK_NAME}`)
            args.push('-Xdock:icon=' + path.join(__dirname, '..', 'images', 'minecraft.icns'))
        }
        args.push('-Xmx' + ConfigManager.getMaxRAM(this.server.rawServer.id))
        args.push('-Xms' + ConfigManager.getMinRAM(this.server.rawServer.id))
        args = args.concat(ConfigManager.getJVMOptions(this.server.rawServer.id))
        args.push('-Djava.library.path=' + tempNativePath)


        args.push(this.modManifest.mainClass)


        args = args.concat(this._resolveForgeArgs())

        return args
    }


    _constructJVMArguments113(mods, tempNativePath){

        const argDiscovery = /\${*(.*)}/


        let args = this.vanillaManifest.arguments.jvm

        let argsList = args
        if(this.secureModsDir != null){
            const secureList = Array.isArray(this.secureModsDir) ? this.secureModsDir : [this.secureModsDir]
            if(secureList.length > 0) argsList.push('-Dfabric.addMods=' + secureList.join(path.delimiter))
        }


        if(this.modManifest.arguments.jvm != null) {
            for(const argStr of this.modManifest.arguments.jvm) {
                args.push(argStr
                    .replaceAll('${library_directory}', this.libPath)
                    .replaceAll('${classpath_separator}', ProcessBuilder.getClasspathSeparator())
                    .replaceAll('${version_name}', this.modManifest.id)
                )
            }
        }


        if(process.platform === 'darwin'){
            args.push(`-Xdock:name=${LAUNCHER_DOCK_NAME}`)
            args.push('-Xdock:icon=' + path.join(__dirname, '..', 'images', 'minecraft.icns'))
        }
        args.push('-Xmx' + ConfigManager.getMaxRAM(this.server.rawServer.id))
        args.push('-Xms' + ConfigManager.getMinRAM(this.server.rawServer.id))
        args = args.concat(ConfigManager.getJVMOptions(this.server.rawServer.id))


        args.push(this.modManifest.mainClass)


        args = args.concat(this.vanillaManifest.arguments.game)

        for(let i=0; i<args.length; i++){
            if(typeof args[i] === 'object' && args[i].rules != null){

                let checksum = 0
                for(let rule of args[i].rules){
                    if(rule.os != null){
                        if(rule.os.name === getMojangOS()
                            && (rule.os.version == null || new RegExp(rule.os.version).test(os.release))){
                            if(rule.action === 'allow'){
                                checksum++
                            }
                        } else {
                            if(rule.action === 'disallow'){
                                checksum++
                            }
                        }
                    } else if(rule.features != null){


                        if(rule.features.has_custom_resolution != null && rule.features.has_custom_resolution === true){
                            if(ConfigManager.getFullscreen()){
                                args[i].value = [
                                    '--fullscreen',
                                    'true'
                                ]
                            }
                            checksum++
                        }
                    }
                }


                if(checksum === args[i].rules.length){
                    if(typeof args[i].value === 'string'){
                        args[i] = args[i].value
                    } else if(typeof args[i].value === 'object'){

                        args.splice(i, 1, ...args[i].value)
                    }


                    i--
                } else {
                    args[i] = null
                }

            } else if(typeof args[i] === 'string'){
                if(argDiscovery.test(args[i])){
                    const identifier = args[i].match(argDiscovery)[1]
                    let val = null
                    switch(identifier){
                        case 'auth_player_name':
                            val = this.authUser.displayName.trim()
                            break
                        case 'version_name':

                            val = this.server.rawServer.id
                            break
                        case 'game_directory':
                            val = this.gameDir
                            break
                        case 'assets_root':
                            val = path.join(this.commonDir, 'assets')
                            break
                        case 'assets_index_name':
                            val = this.vanillaManifest.assets
                            break
                        case 'auth_uuid':
                            val = this.authUser.uuid.trim()
                            break
                        case 'auth_access_token':
                            val = this.authUser.accessToken
                            break
                        case 'user_type':
                            val = this.authUser.type === 'microsoft' ? 'msa' : 'mojang'
                            break
                        case 'version_type':
                            val = this.vanillaManifest.type
                            break
                        case 'resolution_width':
                            val = ConfigManager.getGameWidth()
                            break
                        case 'resolution_height':
                            val = ConfigManager.getGameHeight()
                            break
                        case 'natives_directory':
                            val = args[i].replace(argDiscovery, tempNativePath)
                            break
                        case 'launcher_name':
                            val = args[i].replace(argDiscovery, LAUNCHER_BRAND)
                            break
                        case 'launcher_version':
                            val = args[i].replace(argDiscovery, this.launcherVersion)
                            break
                        case 'classpath':
                            val = this.classpathArg(mods, tempNativePath).join(ProcessBuilder.getClasspathSeparator())
                            break
                    }
                    if(val != null){
                        args[i] = val
                    }
                }
            }
        }


        this._processAutoConnectArg(args)


        args = args.concat(this.modManifest.arguments.game)


        args = args.filter(arg => {
            return arg != null
        })

        return args
    }


    _resolveForgeArgs(){
        const mcArgs = this.modManifest.minecraftArguments.split(' ')
        const argDiscovery = /\${*(.*)}/


        for(let i=0; i<mcArgs.length; ++i){
            if(argDiscovery.test(mcArgs[i])){
                const identifier = mcArgs[i].match(argDiscovery)[1]
                let val = null
                switch(identifier){
                    case 'auth_player_name':
                        val = this.authUser.displayName.trim()
                        break
                    case 'version_name':

                        val = this.server.rawServer.id
                        break
                    case 'game_directory':
                        val = this.gameDir
                        break
                    case 'assets_root':
                        val = path.join(this.commonDir, 'assets')
                        break
                    case 'assets_index_name':
                        val = this.vanillaManifest.assets
                        break
                    case 'auth_uuid':
                        val = this.authUser.uuid.trim()
                        break
                    case 'auth_access_token':
                        val = this.authUser.accessToken
                        break
                    case 'user_type':
                        val = this.authUser.type === 'microsoft' ? 'msa' : 'mojang'
                        break
                    case 'user_properties':
                        val = '{}'
                        break
                    case 'version_type':
                        val = this.vanillaManifest.type
                        break
                }
                if(val != null){
                    mcArgs[i] = val
                }
            }
        }


        this._processAutoConnectArg(mcArgs)


        if(ConfigManager.getFullscreen()){
            mcArgs.push('--fullscreen')
            mcArgs.push(true)
        } else {
            mcArgs.push('--width')
            mcArgs.push(ConfigManager.getGameWidth())
            mcArgs.push('--height')
            mcArgs.push(ConfigManager.getGameHeight())
        }


        mcArgs.push('--modListFile')
        if(this._lteMinorVersion(9)) {
            mcArgs.push(path.basename(this.fmlDir))
        } else {
            mcArgs.push('absolute:' + this.fmlDir)
        }


        if(this.usingLiteLoader){
            mcArgs.push('--modRepo')
            mcArgs.push(this.llDir)


            mcArgs.unshift('com.mumfrey.liteloader.launch.LiteLoaderTweaker')
            mcArgs.unshift('--tweakClass')
        }

        return mcArgs
    }


    _processClassPathList(list) {

        const ext = '.jar'
        const extLen = ext.length
        for(let i=0; i<list.length; i++) {
            const extIndex = list[i].indexOf(ext)
            if(extIndex > -1 && extIndex  !== list[i].length - extLen) {
                list[i] = list[i].substring(0, extIndex + extLen)
            }
        }

    }


    classpathArg(mods, tempNativePath){
        let cpArgs = []

        if(!mcVersionAtLeast('1.17', this.server.rawServer.minecraftVersion) || this.usingFabricLoader) {


            const version = this.vanillaManifest.id
            cpArgs.push(path.join(this.commonDir, 'versions', version, version + '.jar'))
        }


        if(this.usingLiteLoader){
            cpArgs.push(this.llPath)
        }


        const mojangLibs = this._resolveMojangLibraries(tempNativePath)


        const servLibs = this._resolveServerLibraries(mods)


        const finalLibs = {...mojangLibs, ...servLibs}
        cpArgs = cpArgs.concat(Object.values(finalLibs))

        this._processClassPathList(cpArgs)

        return cpArgs
    }


    _resolveMojangLibraries(tempNativePath){
        // 마인크래프트 26.x 부터는 네이티브를 한 폴더에 몰아넣지 않고
        // -Djava.library.path=<natives>/java 처럼 종류별 하위 폴더에 나눠 둡니다.
        // (java / jna / lwjgl / netty)
        const jvmArgs = this.vanillaManifest.arguments != null && Array.isArray(this.vanillaManifest.arguments.jvm)
            ? this.vanillaManifest.arguments.jvm
            : []
        const nestedNatives = jvmArgs.some(a => typeof a === 'string' && a.includes('${natives_directory}/'))
        const nativesRegex = /.+:natives-([^-]+)(?:-(.+))?/
        const libs = {}

        const libArr = this.vanillaManifest.libraries
        fs.ensureDirSync(tempNativePath)
        if(nestedNatives){
            for(const folder of ['java', 'jna', 'lwjgl', 'netty']){
                fs.ensureDirSync(path.join(tempNativePath, folder))
            }
        }

        // 네이티브 jar 안의 DLL/SO 를 대상 폴더에 풀어 놓습니다.
        // (게임이 시작되기 전에 끝나야 하므로 동기로 씁니다)
        const extractNativeJar = (jarPath, targetDir, exclusionArr) => {
            fs.ensureDirSync(targetDir)
            const zip = new AdmZip(jarPath)
            for(const entry of zip.getEntries()){
                if(entry.isDirectory){
                    continue
                }
                const fileName = entry.entryName
                if(exclusionArr.some(exclusion => fileName.indexOf(exclusion) > -1)){
                    continue
                }
                const extractName = fileName.includes('/')
                    ? fileName.substring(fileName.lastIndexOf('/') + 1)
                    : fileName
                const dest = path.join(targetDir, extractName)
                fs.ensureDirSync(path.dirname(dest))
                fs.writeFileSync(dest, entry.getData())
            }
        }

        for(let i=0; i<libArr.length; i++){
            const lib = libArr[i]
            if(!isLibraryCompatible(lib.rules, lib.natives)){
                continue
            }

            if(lib.natives != null) {
                // 예전 형식: downloads.classifiers 에서 플랫폼별 아카이브를 고릅니다.
                const exclusionArr = lib.extract != null ? lib.extract.exclude : ['META-INF/']
                const artifact = lib.downloads.classifiers[lib.natives[getMojangOS()].replace('${arch}', process.arch.replace('x', ''))]
                if(artifact == null){
                    continue
                }
                extractNativeJar(path.join(this.libPath, artifact.path), tempNativePath, exclusionArr)
            }
            else if(lib.name.includes('natives-')) {
                const regexTest = nativesRegex.exec(lib.name)
                const arch = regexTest[2] ?? 'x64'
                if(arch != process.arch) {
                    continue
                }
                const exclusionArr = lib.extract != null ? lib.extract.exclude : ['META-INF/', '.git', '.sha1']
                const artifact = lib.downloads != null ? lib.downloads.artifact : null
                if(artifact == null){
                    continue
                }
                if(nestedNatives){
                    // 26.x: 네이티브 jar 를 클래스패스에 올리면 게임이 직접 풀어서 씁니다.
                    libs[lib.name] = path.join(this.libPath, artifact.path)
                } else {
                    extractNativeJar(path.join(this.libPath, artifact.path), tempNativePath, exclusionArr)
                }
            }
            else {
                const dlInfo = lib.downloads
                const artifact = dlInfo.artifact
                const to = path.join(this.libPath, artifact.path)
                const versionIndependentId = lib.name.substring(0, lib.name.lastIndexOf(':'))
                libs[versionIndependentId] = to
            }
        }

        return libs
    }


    _resolveServerLibraries(mods){
        const mdls = this.server.modules
        let libs = {}


        for(let mdl of mdls){
            const type = mdl.rawModule.type
            if(type === Type.ForgeHosted || type === Type.Fabric || type === Type.Library){
                libs[mdl.getVersionlessMavenIdentifier()] = mdl.getPath()
                if(mdl.subModules.length > 0){
                    const res = this._resolveModuleLibraries(mdl)
                    libs = {...libs, ...res}
                }
            }
        }


        for(let i=0; i<mods.length; i++){
            if(mods.sub_modules != null){
                const res = this._resolveModuleLibraries(mods[i])
                libs = {...libs, ...res}
            }
        }

        return libs
    }


    _resolveModuleLibraries(mdl){
        if(mdl.subModules.length === 0){
            return {}
        }
        let libs = {}
        for(let sm of mdl.subModules){
            if(sm.rawModule.type === Type.Library){

                if(sm.rawModule.classpath ?? true) {
                    libs[sm.getVersionlessMavenIdentifier()] = sm.getPath()
                }
            }


            if(mdl.subModules.length > 0){
                const res = this._resolveModuleLibraries(sm)
                libs = {...libs, ...res}
            }
        }
        return libs
    }

}

module.exports = ProcessBuilder


// ===== 진단 로그 헬퍼 =====
// 렌더러에서 main 프로세스로 보내 <userData>/logs/launcher.log 에 기록합니다.
function pbLog(scope, message) {
    try {
        require('electron').ipcRenderer.send('launcherLog', scope, message)
    } catch (_err) {
        // 로그를 못 남겨도 실행을 막지 않습니다.
    }
}


function pbLogSection(title) {
    pbLog('----', '')
    pbLog('----', '========== ' + title + ' ==========')
}


// 게임이 남긴 logs/latest.log 마지막 부분을 런처 로그에 붙입니다.
// 파일이 없으면 "게임이 로그를 만들기 전에 죽었다"는 뜻이라 그 자체가 단서입니다.
function pbLogGameLogTail(gameDir, maxLines = 150) {
    try {
        const fsMod = require('fs')
        const file = require('path').join(gameDir, 'logs', 'latest.log')
        if (!fsMod.existsSync(file)) {
            pbLog('GAMELOG', '게임 로그 파일이 없습니다: ' + file)
            pbLog('GAMELOG', '→ 게임이 로그를 만들기 전에 종료되었습니다. (Java 실행 실패이거나 즉시 종료)')
            return
        }
        const text = fsMod.readFileSync(file, 'utf8')
        const lines = text.split('\n')
        const tail = lines.slice(Math.max(0, lines.length - maxLines))
        pbLog('GAMELOG', '게임 로그 마지막 ' + tail.length + '줄 — ' + file)
        tail.forEach(l => pbLog('GAMELOG', l))
    } catch (err) {
        pbLog('GAMELOG', '게임 로그를 읽지 못했습니다: ' + (err.message || err))
    }
}

// 로그에 남기면 안 되는 값을 가립니다.
// 기존 마스킹은 토큰을 못 찾으면(findIndex = -1) 그대로 노출되는 문제가 있었습니다.
function pbSanitizeArgs(args) {
    const SECRET_FLAGS = ['--accessToken', '--clientId', '--xuid', '--uuid', '--session']
    const out = []
    let maskNext = false
    for (const raw of args) {
        if (maskNext) {
            out.push('**********')
            maskNext = false
            continue
        }
        const a = String(raw)
        if (SECRET_FLAGS.indexOf(a) >= 0) {
            out.push(a)
            maskNext = true
            continue
        }
        // JWT 형태 (eyJ... ) 는 통째로 가립니다.
        if (/^eyJ[A-Za-z0-9_-]{8,}/.test(a)) {
            out.push('**********(토큰)')
            continue
        }
        // 32자리 16진수는 UUID 로 보고 가립니다.
        if (/^[0-9a-fA-F]{32}$/.test(a)) {
            out.push('**********(uuid)')
            continue
        }
        out.push(a)
    }
    return out
}
