export type ModelRef = { provider: string; id: string };

// Only parse explicit provider/id pins. A live session provider can itself contain "/".
export function parsePin(pin: string): ModelRef {
	const slash = pin.indexOf("/");
	return { provider: pin.slice(0, slash), id: pin.slice(slash + 1) };
}

export function modelName({ provider, id }: ModelRef) {
	return `${provider}/${id}`;
}

export function modelKey({ provider, id }: ModelRef) {
	return JSON.stringify([provider, id]);
}

export function sameModel(a: ModelRef | undefined, b: ModelRef | undefined) {
	return !!a && !!b && a.provider === b.provider && a.id === b.id;
}
