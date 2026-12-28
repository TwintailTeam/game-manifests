const crypto = require("crypto");
const { writeFileSync, readFileSync, existsSync } = require("fs");

const LAUNCH_ENDPOINTS = [
    "https://launch-server-ob.silverpalacegame.com/api/v2/launch/getGameDataV7",
    "https://launch-server-ob.elementagames.com/api/v2/launch/getGameDataV7"
];

const SERVER_PUBKEY_SPKI_B64 =
    "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEQ8VBykKJbU402qE1GM6+3Z7D4P+PDhuzi9ibuJzpNXCtsThy+I4c5DQhzA9OkjWq3QU+4TFoXU3f4lluzsACPg==";
const MANIFEST_KEY = Buffer.from("vs0U9Jo1Iz3TpEfnTORHm7Eh", "ascii");
const MANIFEST_IV = Buffer.from("1aORFg5tC2AT5MBM", "ascii");
const SIGN_KEY = Buffer.from(MANIFEST_KEY.toString("base64"), "ascii");

const sppath = `${__dirname}/generated/silverpalace_global.json`;
const spgraphicsapi = [{ value: "-dx11", name: "DirectX 11" }, { value: "-dx12", name: "DirectX 12" }];
const assetcfg = {
    game_icon: "https://silverpalace.elementagames.com/favicon.ico",
    game_background: "https://s.elementagames.com/uploads/file/20261212/6fae7887ce80e3f953580af4b50520c5.jpg",
    game_live_background: ""
};

async function fetchGameData() {
    const serverPubKey = crypto.createPublicKey({
        key: Buffer.from(SERVER_PUBKEY_SPKI_B64, "base64"),
        format: "der",
        type: "spki"
    });
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const clientPubDer = publicKey.export({ format: "der", type: "spki" });
    const shared = crypto.diffieHellman({ privateKey, publicKey: serverPubKey });
    const aesKey = crypto.createHash("sha256").update(shared).digest();

    const plaintext = Buffer.from(JSON.stringify({
        appId: "silver",
        baseVersion: "",
        clientIp: "",
        env: "",
        launchPlatform: "official",
        region: ""
    }), "utf8");
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", aesKey, iv);
    const sealed = Buffer.concat([iv, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

    const ts = Math.floor(Date.now() / 1000).toString();
    const nonce = crypto.randomUUID();
    const bodyHash = crypto.createHash("sha256").update(sealed).digest("hex");
    const signature = crypto.createHmac("sha256", SIGN_KEY).update(`launch-server\n${ts}\n${nonce}\n${bodyHash}`, "utf8").digest("hex");

    const headers = {
        "Content-Type": "application/json",
        "Lys-Service": "launch-server",
        "Lys-Client-Pub": clientPubDer.toString("base64"),
        "Lys-Timestamp": ts,
        "Lys-Nonce": nonce,
        "Lys-Sign": signature,
        "lys-request-base64encoded": "true"
    };

    let lastErr;
    for (const url of LAUNCH_ENDPOINTS) {
        try {
            const rsp = await fetch(url, { method: "POST", headers, body: sealed.toString("base64") });
            if (rsp.status !== 200) { lastErr = new Error(`HTTP ${rsp.status} from ${url}`); continue; }
            const body = await rsp.json();
            if (body.code !== 0) { lastErr = new Error(`Elementa API error ${body.code}`); continue; }
            const encoded = body.ret || body.data;
            if (!encoded) { lastErr = new Error(`Missing payload from ${url}`); continue; }
            const raw = Buffer.from(encoded, "base64");
            const decipher = crypto.createDecipheriv("aes-256-gcm", aesKey, raw.subarray(0, 12));
            decipher.setAuthTag(raw.subarray(raw.length - 16));
            const plain = Buffer.concat([decipher.update(raw.subarray(12, raw.length - 16)), decipher.final()]);
            return JSON.parse(plain.toString("utf8"));
        } catch (err) {
            lastErr = err;
        }
    }
    throw lastErr;
}

function decryptManifest(rawBytes) {
    const outer = JSON.parse(rawBytes.toString("utf8"));
    const decipher = crypto.createDecipheriv("aes-192-cbc", MANIFEST_KEY, MANIFEST_IV);
    const plain = Buffer.concat([decipher.update(Buffer.from(outer.encryptData, "base64")), decipher.final()]);
    return JSON.parse(plain.toString("utf8"));
}

async function generateManifest() {
    const data = await fetchGameData();

    const version = data.version.current;
    const resListUrl = data.mainPackageCdnNodes[0].replace(/\/+$/, "");
    const relManifestUrl = data.fileListManifest.manifestFileUrl.replace(/^\/+/, "");
    const indexFile = `${resListUrl}/${relManifestUrl}`;
    const manifestMd5 = data.fileListManifest.manifestFileMd5.toLowerCase();

    const rsp = await fetch(indexFile);
    if (rsp.status !== 200) throw new Error(`HTTP ${rsp.status} from ${indexFile}`);
    const rawBytes = Buffer.from(await rsp.arrayBuffer());
    if (crypto.createHash("md5").update(rawBytes).digest("hex") !== manifestMd5) {
        throw new Error("Elementa manifest MD5 mismatch");
    }
    const catalog = decryptManifest(rawBytes);
    const total = catalog.files.reduce((sum, file) => sum + file.size, 0).toString();

    const versioninfo = {
        metadata: {
            versioned_name: `Silver Palace ${version} (Global)`,
            version,
            download_mode: "DOWNLOAD_MODE_RAW",
            game_hash: "",
            index_file: indexFile,
            res_list_url: resListUrl,
            diff_list_url: {
                game: "",
                en_us: "",
                zh_cn: "",
                ja_jp: "",
                ko_kr: ""
            }
        },
        assets: assetcfg,
        game: {
            full: [{
                file_url: indexFile,
                compressed_size: total,
                decompressed_size: total,
                file_hash: `md5:${manifestMd5}`,
                file_path: "",
                region_code: ""
            }],
            diff: []
        },
        audio: { full: [], diff: [] }
    };

    const gameversions = [];
    // append version
    if (process.argv[2] === "append" && existsSync(sppath)) {
        const existing = JSON.parse(readFileSync(sppath, "utf8"));
        gameversions.push(versioninfo);
        existing.game_versions.forEach(v => {
            if (v.metadata.version !== version) gameversions.push(v);
        });
    } else {
        gameversions.push(versioninfo);
    }

    return {
        version: 1,
        display_name: "Silver Palace (Global)",
        biz: "silverpalace_global",
        latest_version: version,
        game_versions: gameversions,
        paths: {
            audio_pkg_res_dir: "",
            exe_filename: "SilverPalaceClient.exe",
            installation_dir: "",
            screenshot_dir: "",
            screenshot_dir_relative_to: "game_dir"
        },
        assets: assetcfg,
        telemetry_hosts: [],
        extra: {
            fps_unlock_options: [],
            graphics_api_options: {
                default: "-dx12",
                options: spgraphicsapi
            },
            switches: {
                fps_unlocker: false,
                jadeite: false,
                xxmi: false,
                graphics_api: true
            },
            compat_overrides: {
                install_to_prefix: false,
                disable_protonfixes: true,
                protonfixes_id: "",
                protonfixes_store: "",
                stub_wintrust: false,
                block_first_req: false,
                proton_compat_config: ["noxalia"],
                override_runner: {
                    linux: { enabled: false, runner_version: "" },
                    macos: { enabled: false, runner_version: "" }
                },
                min_runner_versions: [],
                winetricks_verbs: []
            },
            steam_import_config: {
                enabled: false,
                steam_appid_txt: "",
                steam_api_dll: ""
            },
            preload: {}
        }
    };
}

generateManifest().then(r => {
    writeFileSync(sppath, JSON.stringify(r, null, 2), { encoding: "utf8" });
}).catch(err => {
    console.error(err.message);
    process.exitCode = 1;
});
