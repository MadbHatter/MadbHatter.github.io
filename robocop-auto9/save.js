// Reads a RoboCop: Rogue City save (.sav) and pulls out what the Auto-9 planner needs:
// owned boards with their chip placements, the chip inventory and the Technology skill.
// No DOM here, so the same file runs in the page and under `node --test`.
//
// File layout:
//   zlib stream, then uint32 uncompressed size.
//   Inside: int32, FString game version, int32, then object records until the end:
//     FString object path, FString class, int32 size, <size bytes body>, int32 0
//   Body: int32, int32, FString class, FString package, int32 size, int32 0,
//         Unreal tagged properties ending with "None".
// Every level you visited keeps a stale copy of the player records. The live ones are the
// children of the single BP_MyGameState_C record, which belongs to the level you saved in.

const Auto9Save = (() => {
    const latin1 = new TextDecoder('latin1');
    const utf16 = new TextDecoder('utf-16le');

    class Reader {
        constructor(bytes, offset = 0) {
            this.bytes = bytes;
            this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            this.pos = offset;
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

    function readTag(r) {
        const name = r.str();
        if (name === 'None' || name === '') return null;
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
                if (tag.inner === 'StructProperty') readTag(r); // one tag describes every element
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

    // 1 = reference by path; 0 = object stored inline (class, package, its properties).
    function readObject(r) {
        if (r.i32() === 1) return { path: r.str() };
        const cls = r.str();
        if (!cls) return null;
        const pkg = r.str();
        r.i32(); r.i32(); // property size, 0
        return { class: cls, package: pkg, props: readProps(r) };
    }

    function* records(data) {
        const r = new Reader(data);
        r.i32();
        const version = r.str();
        r.i32();
        yield { version };
        while (r.pos < data.length) {
            const path = r.str();
            const cls = r.str();
            const size = r.i32();
            yield { path, class: cls, body: r.pos, size };
            r.need(size + 4);
            r.pos += size + 4;
        }
    }

    function recordProps(data, record) {
        const r = new Reader(data, record.body);
        r.i32(); r.i32(); r.str(); r.str(); r.i32(); r.i32();
        return readProps(r);
    }

    const enumValue = (s) => (typeof s === 'string' ? s.slice(s.lastIndexOf(':') + 1) : s);

    // Reads already-decompressed save bytes.
    function read(data) {
        const all = [...records(data)];
        const version = all.shift().version;
        const gameState = all.find(x => x.class.startsWith('BP_MyGameState'));
        if (!gameState) throw new Error('no game state in this save (is it a RoboCop: Rogue City save?)');
        const child = (cls) => all.find(x => x.class === cls && x.path.startsWith(`${gameState.path}.`));
        const progression = child('PlayerProgressionManager');
        const backpack = child('Backpack');
        if (!progression || !backpack) throw new Error('save has no player data');

        const ppm = recordProps(data, progression);
        const bag = recordProps(data, backpack);

        const boards = {};
        for (const [id, board] of ppm.WeaponBoards || []) {
            boards[id] = (board.AssignedChips || []).map(([slot, chip]) => ({
                slot,
                chipId: chip.ChipId,
                rotation: chip.RotationOffset ?? 0,
            }));
        }

        const chips = [];
        for (const s of bag.ChipsSlots || []) {
            const props = s.Item && s.Item.props;
            if (!props || !s.UniqueItemId) continue;
            chips.push({
                id: s.UniqueItemId,
                shape: enumValue(props.ConnectionType) ?? 'Omni', // enum default
                boost: props.Boost ?? 0,
                tier: props.ChipTier ?? 0,
            });
        }

        const tech = (ppm.AttributeCache || []).find(a => a.AttributeName === 'TechnologyLevel');
        return {
            version,
            level: gameState.path.slice(gameState.path.lastIndexOf('/') + 1, gameState.path.indexOf('.')),
            activeBoard: ppm.ActiveWeaponBoard && ppm.ActiveWeaponBoard !== 'None' ? ppm.ActiveWeaponBoard : null,
            technology: tech ? Math.round(tech.AttributeValue) : null,
            boards,
            chips,
        };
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

    return { read, inflate, load };
})();

if (typeof module !== 'undefined') module.exports = Auto9Save;
