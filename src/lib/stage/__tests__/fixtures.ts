import type { StageItem, StageRoom } from "@/types/stage"

/** A small sanctuary: three inputs, two wedge mixes, a console and a stage box. */
export function testRoom(): StageRoom {
    return {
        id: "room-1",
        orgId: "crc",
        name: "Sanctuary",
        canvas: { width: 1000, height: 600 },
        base: [
            { id: "w1", kind: "wall", x: 0, y: 0, points: [[0, 0], [1000, 0]] },
            { id: "bima", kind: "platform", x: 300, y: 40, w: 400, h: 160, label: "Bima" },
            { id: "fb1", kind: "floorbox", x: 500, y: 220 },
        ],
        patch: {
            inputs: [
                { id: "in-gtr", channel: 3, source: "Guitar DI", di: true },
                { id: "in-vox1", channel: 1, source: "Vocal 1", mic: "SM58" },
                { id: "in-keys", channel: 5, source: "Keys L", di: true },
                { id: "in-spare", channel: 9, source: "Spare" },
            ],
            outputs: [
                { id: "mix-1", kind: "wedge", label: "Wedge 1", bus: 1 },
                { id: "mix-2", kind: "wedge", label: "Wedge 2", bus: 2 },
            ],
            devices: [
                { id: "sb", kind: "stagebox", label: "Stage box" },
                { id: "desk", kind: "console", label: "X32", model: "Behringer X32" },
                { id: "amp", kind: "amp", label: "Wedge amp" },
            ],
            links: [
                { id: "l1", from: { device: "sb", socket: "AES50 A" }, to: { device: "desk", socket: "AES50 A" }, cable: "Cat5" },
                { id: "l2", from: { device: "desk" }, to: { device: "amp" } },
            ],
        },
        updatedAt: "2026-12-01T00:00:00Z",
        updatedBy: "u",
        rev: 1,
    }
}

export function testItems(): StageItem[] {
    return [
        { id: "p-vox", kind: "position", x: 500, y: 120, role: "Vocal Lead", inputIds: ["in-vox1"], wedgeId: "wg-1" },
        { id: "p-gtr", kind: "position", x: 400, y: 120, role: "Guitar", instrument: "guitar", inputIds: ["in-gtr"], wedgeId: "wg-1" },
        { id: "p-keys", kind: "position", x: 620, y: 130, role: "Keys", instrument: "keyboard", inputIds: ["in-keys"], wedgeId: "wg-2", seated: true },
        { id: "wg-1", kind: "wedge", x: 450, y: 170, outputId: "mix-1" },
        { id: "wg-2", kind: "wedge", x: 620, y: 175, outputId: "mix-2" },
        { id: "seat-l", kind: "seating", x: 300, y: 420, label: "Left block", shape: "rows", rows: 3, chairs: [10, 10, 12] },
        { id: "seat-arc", kind: "seating", x: 700, y: 360, label: "Choir", shape: "arc", rows: 2, chairs: [6, 8], radius: 60, spanDeg: 120 },
        { id: "f-lectern", kind: "furniture", x: 500, y: 60, type: "lectern", label: "Lectern" },
        { id: "g-amp", kind: "gear", x: 380, y: 150, type: "amp", label: "Guitar amp" },
        { id: "pw-1", kind: "power", x: 420, y: 160, label: "Strip A" },
        { id: "c-1", kind: "cable", points: [[420, 160], [500, 220]], label: "Snake", crossesWalkway: true },
        { id: "lb-1", kind: "label", x: 500, y: 280, text: "Aisle" },
    ]
}
