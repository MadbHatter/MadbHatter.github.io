// Reads a RoboCop: Rogue City or Unfinished Business save (.sav) and pulls out what the Auto-9
// planner needs: owned boards with their chip placements, the chip inventory, the Technology
// skill, which map items (loot, containers, safes, training disks) are picked up or opened, and
// which notes are read and how far each quest got.
// No DOM here, so the same file runs in the page and under `node --test`.
//
// File layout:
//   zlib stream, then uint32 uncompressed size.
//   Inside: int32 format (9 = Rogue City, 10 = Unfinished Business), FString game version,
//   int32, then object records until the end:
//     FString object path, FString class, int32 size, <body>, int32 0
//   Body (size bytes, plus 4 uncounted ones in format 10): int32, int32, [format 10: int32],
//         FString class, FString package, int32 size, int32 0,
//         Unreal tagged properties ending with "None".
// Every level you visited keeps a stale copy of the player records. The live ones are the
// children of the single game state record (BP_MyGameState_C, or BP_MyGameState_DLC_C in
// Unfinished Business), which belongs to the level you saved in.

const Auto9Save = (() => {
    const latin1 = new TextDecoder('latin1');
    const utf16 = new TextDecoder('utf-16le');

    class Reader {
        // completeTypes: format 10 saves write property tags the UE 5.4 way (see readTag).
        constructor(bytes, offset = 0, completeTypes = false) {
            this.bytes = bytes;
            this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            this.pos = offset;
            this.completeTypes = completeTypes;
        }
        need(n) {
            if (n < 0 || this.pos + n > this.bytes.length) throw new Error(`save is truncated or not a RoboCop save (at byte ${this.pos})`);
        }
        u8() { this.need(1); return this.bytes[this.pos++]; }
        i32() { this.need(4); const v = this.view.getInt32(this.pos, true); this.pos += 4; return v; }
        f32() { this.need(4); const v = this.view.getFloat32(this.pos, true); this.pos += 4; return v; }
        str() {
            const n = this.i32();
            if (n === 0) return '';
            const len = n > 0 ? n : -2 * n;
            this.need(len);
            const raw = this.bytes.subarray(this.pos, this.pos + len - (n > 0 ? 1 : 2)); // drop the terminator
            this.pos += len;
            return (n > 0 ? latin1 : utf16).decode(raw);
        }
    }

    // Format 9: name, type name, size, array index, type-specific extras, has-guid byte.
    // Format 10 (UE 5.4): name, type as a tree of names (each with its parameter count, e.g.
    // ArrayProperty(StructProperty(Vector(/Script/CoreUObject)))), size, a flags byte. A bool's
    // value is a flag bit; array index, guid and extensions only follow when flagged.
    function readTag(r) {
        const name = r.str();
        if (name === 'None' || name === '') return null;
        if (r.completeTypes) {
            const type = readTypeName(r);
            const tag = { name, type: type.name, size: r.i32() };
            const flags = r.u8();
            const param = (i) => (type.params[i] ? type.params[i].name : 'None');
            switch (tag.type) {
                case 'StructProperty': tag.struct = param(0); break;
                case 'BoolProperty': tag.bool = (flags & 0x10) !== 0; break;
                case 'ByteProperty':
                case 'EnumProperty': tag.enum = param(0); break;
                case 'ArrayProperty':
                case 'SetProperty': tag.inner = param(0); break;
                case 'MapProperty': tag.key = param(0); tag.value = param(1); break;
            }
            if (flags & 0x01) r.i32(); // array index
            if (flags & 0x02) r.pos += 16; // property guid
            if (flags & 0x04) throw new Error('unsupported property extensions');
            return tag;
        }
        const tag = { name, type: r.str(), size: r.i32() };
        r.i32(); // array index
        switch (tag.type) {
            case 'StructProperty': tag.struct = r.str(); r.pos += 16; break; // + struct guid
            case 'BoolProperty': tag.bool = r.u8() !== 0; break;
            case 'ByteProperty':
            case 'EnumProperty': tag.enum = r.str(); break;
            case 'ArrayProperty':
            case 'SetProperty': tag.inner = r.str(); break;
            case 'MapProperty': tag.key = r.str(); tag.value = r.str(); break;
        }
        if (r.u8()) r.pos += 16; // property guid
        return tag;
    }

    function readTypeName(r) {
        const name = r.str();
        const count = r.i32();
        return { name, params: Array.from({ length: count }, () => readTypeName(r)) };
    }

    // Reads tagged properties into a plain object. Values this reader doesn't understand
    // (binary structs like Vector, unusual containers) become undefined instead of failing,
    // because each tag says how many bytes to skip.
    function readProps(r) {
        const out = {};
        for (let tag; (tag = readTag(r));) {
            const end = r.pos + tag.size;
            try { out[tag.name] = readValue(r, tag); } catch { out[tag.name] = undefined; }
            r.pos = end;
        }
        return out;
    }

    function readScalar(r, type) {
        switch (type) {
            case 'IntProperty': return r.i32();
            case 'FloatProperty': return r.f32();
            case 'BoolProperty': return r.u8() !== 0;
            case 'StrProperty':
            case 'NameProperty':
            case 'EnumProperty': return r.str();
            case 'ObjectProperty': return readObject(r);
            case 'StructProperty': return readProps(r);
            default: throw new Error(`unsupported ${type}`);
        }
    }

    function readValue(r, tag) {
        switch (tag.type) {
            case 'BoolProperty': return tag.bool;
            case 'ByteProperty': return tag.enum === 'None' ? r.u8() : r.str();
            case 'StructProperty': return readProps(r);
            case 'ArrayProperty':
            case 'SetProperty': {
                if (tag.type === 'SetProperty') r.i32(); // elements to remove
                const count = r.i32();
                // Format 9: one tag describes every element. UE 5.4 has it in the type already.
                if (tag.inner === 'StructProperty' && !r.completeTypes) readTag(r);
                return Array.from({ length: count }, () => readScalar(r, tag.inner));
            }
            case 'MapProperty': {
                r.i32(); // keys to remove
                const count = r.i32();
                return Array.from({ length: count }, () => [readScalar(r, tag.key), readScalar(r, tag.value)]);
            }
            default: return readScalar(r, tag.type);
        }
    }

    // 1 = reference by path; 0 = object stored inline (class, package, property size, 0, its
    // properties). Some objects (quests) keep more data after their properties, so the size
    // decides where the next value starts.
    function readObject(r) {
        if (r.i32() === 1) return { path: r.str() };
        const cls = r.str();
        if (!cls) return null;
        const pkg = r.str();
        const size = r.i32();
        r.i32();
        const start = r.pos;
        const props = readObjectProps(r);
        r.pos = start + size;
        return { class: cls, package: pkg, props };
    }

    // An object's properties. UE 5.4 (format 10) starts them with a serialization control byte.
    function readObjectProps(r) {
        if (r.completeTypes) r.u8();
        return readProps(r);
    }

    function* records(data) {
        const r = new Reader(data);
        const format = r.i32();
        const extra = format >= 10 ? 4 : 0; // the body field format 10 added; its size leaves it out
        const version = r.str();
        r.i32();
        yield { version };
        while (r.pos < data.length) {
            const path = r.str();
            const cls = r.str();
            const size = r.i32();
            yield { path, class: cls, body: r.pos, size, extra };
            r.need(size + extra + 4);
            r.pos += size + extra + 4;
        }
    }

    function recordProps(data, record) {
        const r = new Reader(data, record.body, record.extra > 0);
        r.i32(); r.i32();
        if (record.extra) r.i32();
        r.str(); r.str(); r.i32(); r.i32();
        return readObjectProps(r);
    }

    const enumValue = (s) => (typeof s === 'string' ? s.slice(s.lastIndexOf(':') + 1) : s);

    // Map marker ids (as publish_site.py makes them): CRC-32 of the actor's sub-level package and
    // name ("L06_SteelMill_Gameplay.BP_OCP_Chest_C_3"), in base 36.
    const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
        for (let k = 0; k < 8; k++) n = n & 1 ? 0xEDB88320 ^ (n >>> 1) : n >>> 1;
        return n >>> 0;
    });
    function markerId(actorId) {
        let crc = 0xFFFFFFFF;
        for (let i = 0; i < actorId.length; i++) crc = CRC_TABLE[(crc ^ actorId.charCodeAt(i)) & 0xFF] ^ (crc >>> 8);
        return ((crc ^ 0xFFFFFFFF) >>> 0).toString(36);
    }

    // Whether a saved actor of a map marker's class was picked up or opened; undefined when its
    // record doesn't say. Picked-up boards leave no record; app.js goes by the owned boards.
    const pickedUp = (p) => (p.Amount === undefined ? undefined : p.Amount === 0);
    const LOOTED = {
        B_LootItem_C: pickedUp,
        B_LootItemQuest_C: pickedUp,
        BP_OCP_Chest_C: (p) => p.bLooted,
        BP_GangStashMarker_v2_C: (p) => p.bLooted,
        BP_Safe_C: (p) => p.SafeOpened,
        B_SkillItem_C: (p) => p['IsLooted?'],
        BP_Robo_Loot_Container_Base_C: (p) => (Array.isArray(p.Slots) && p.Slots.length ? p.Slots.every(s => s.bIsLootTaken === true) : undefined),
    };

    // Map marker id -> looted, for the marker actors this save has records of (levels visited).
    function loot(data, all) {
        const out = {};
        for (const record of all) {
            const looted = LOOTED[record.class];
            // An actor's record path: /Game/.../Package.Package:PersistentLevel.Actor
            const level = record.path.indexOf(':PersistentLevel.');
            if (!looted || level < 0 || record.path.indexOf('.', level + 17) >= 0) continue;
            const pkg = record.path.slice(record.path.lastIndexOf('/', level) + 1, record.path.indexOf('.', record.path.lastIndexOf('/', level)));
            const value = looted(recordProps(data, record));
            if (typeof value === 'boolean') out[markerId(`${pkg}.${record.path.slice(level + 17)}`)] = value;
        }
        return out;
    }

    // Reads already-decompressed save bytes.
    function read(data) {
        const all = [...records(data)];
        const version = all.shift().version;
        const gameState = all.find(x => x.class.startsWith('BP_MyGameState'));
        if (!gameState) throw new Error('no game state in this save (is it a RoboCop save?)');
        const child = (cls) => all.find(x => x.class === cls && x.path.startsWith(`${gameState.path}.`));
        const progression = child('PlayerProgressionManager');
        const backpack = child('Backpack');
        if (!progression || !backpack) throw new Error('save has no player data');
        const objectives = child('ObjectivesManager');

        const ppm = recordProps(data, progression);
        const bag = recordProps(data, backpack);

        const boards = {};
        for (const [id, board] of ppm.WeaponBoards || []) {
            boards[id] = (board.AssignedChips || []).map(([slot, chip]) => ({ slot, chipId: chip.ChipId }));
        }

        const chips = [];
        for (const s of bag.ChipsSlots || []) {
            const props = s.Item && s.Item.props;
            if (!props || !s.UniqueItemId) continue;
            chips.push({
                id: s.UniqueItemId,
                shape: enumValue(props.ConnectionType) ?? 'Omni', // enum default
                rotation: props.RotationOffset ?? 0, // fixed per chip; placements repeat it
                boost: props.Boost ?? 0,
                tier: props.ChipTier ?? 0,
            });
        }

        const tech = (ppm.AttributeCache || []).find(a => a.AttributeName === 'TechnologyLevel');
        // SavedLevelName is the level loading the save resumes in. The game state's record path is
        // where it was written: for an end-of-mission autosave the mission just finished, and in
        // Unfinished Business always MAP_StartingMap. UnlockedIndexes: the notes read so far (their
        // DT_Indexes rows).
        const { SavedLevelName: savedLevel, UnlockedIndexes: notes } = recordProps(data, gameState);
        return {
            version,
            game: gameState.class.includes('_DLC') ? 'unfinishedBusiness' : 'rogueCity',
            level: typeof savedLevel === 'string' && savedLevel && savedLevel !== 'None'
                ? savedLevel
                : gameState.path.slice(gameState.path.lastIndexOf('/') + 1, gameState.path.indexOf('.')),
            activeBoard: ppm.ActiveWeaponBoard && ppm.ActiveWeaponBoard !== 'None' ? ppm.ActiveWeaponBoard : null,
            technology: tech ? Math.round(tech.AttributeValue) : null,
            boards,
            chips,
            loot: loot(data, all),
            notes: Array.isArray(notes) ? notes.filter(n => typeof n === 'string') : [],
            quests: objectives ? questsOf(recordProps(data, objectives).Objectives) : {},
        };
    }

    // The quests started so far, quest id (its class without _C, as the map data names it) ->
    // { state: 'Inactive' | 'Active' | 'Completed' | 'Failed', stage, history: stages passed }.
    function questsOf(objectives) {
        const out = {};
        for (const o of objectives || []) {
            if (!o || !o.class || !o.props) continue;
            out[o.class.replace(/_C$/, '')] = {
                state: enumValue(o.props.State) ?? 'Inactive', // enum default
                stage: o.props.CurrentStage ?? 0,
                history: Array.isArray(o.props.StagesHistory) ? o.props.StagesHistory : [],
            };
        }
        return out;
    }

    // Decompresses a .sav file (Uint8Array).
    async function inflate(file) {
        if (file.length < 6 || file[0] !== 0x78) throw new Error('not a RoboCop: Rogue City save (expected a zlib stream)');
        const size = new DataView(file.buffer, file.byteOffset + file.length - 4, 4).getUint32(0, true);
        const stream = new Blob([file.subarray(0, file.length - 4)]).stream().pipeThrough(new DecompressionStream('deflate'));
        const data = new Uint8Array(await new Response(stream).arrayBuffer());
        if (data.length !== size) throw new Error(`save decompressed to ${data.length} bytes, expected ${size}`);
        return data;
    }

    async function load(file) {
        return read(await inflate(file));
    }

    return { read, inflate, load, markerId };
})();

if (typeof module !== 'undefined') module.exports = Auto9Save;
