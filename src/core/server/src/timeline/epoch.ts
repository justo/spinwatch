// Which database the timeline's cached history came from (#462). A client holding
// tiles from another epoch discards them: an import or reset rewrote history, and
// a restart may have run either.
const boot = crypto.randomUUID().slice(0, 8);
let generation = 0;

export function dataEpoch(): string {
	return `${boot}:${generation}`;
}

export function bumpDataEpoch(): void {
	generation++;
}
