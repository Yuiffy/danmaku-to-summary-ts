/** A bubble entrance and two short cascades for successive UI elements.
 * The same event offsets can drive the image layers and the sound envelope. */
export const drops = {
    bubble_pop: { duration: .19, beats: [0] },
    pop_triple: { duration: .74, beats: [0, .24, .56] },
    pop_run: { duration: .86, beats: [0, .12, .24, .36, .47, .58, .69] }
} as const;

export function dropSource(id: keyof typeof drops, duration: number, level: number) {
    const { beats } = drops[id];
    const pulses = beats.map((delay, index) => {
        const t = '(t-' + delay + ')';
        const frequency = beats.length === 1 ? 470 : 330 + index * 51;
        // Each transient has its own soft attack, so a new bubble never starts
        // with a discontinuity. The outer fade handles a shortened final cue.
        return 'if(between(' + t + ',0,.18),.54*min(1,' + t + '/.004)*min(1,(.18-' + t + ')/.05)'
            + '*exp(-14*' + t + ')*sin(2*PI*(' + frequency + '*' + t + '+1550*' + t + '*' + t + ')),0)';
    });
    return "aevalsrc='" + pulses.join('+') + "':s=48000:d=" + duration + ',volume=' + level + 'dB';
}
