/** Expand a single `{a,b}` brace group; returns the original pattern when none exist. */
export function expandGlobBraces(pattern: string): string[] {
	const match = pattern.match(/^(.*)\{([^{}]+)\}(.*)$/);
	if (!match) {
		return [pattern];
	}
	const [, prefix, body, suffix] = match;
	return body.split(',').flatMap((option) => expandGlobBraces(`${prefix}${option.trim()}${suffix}`));
}

/** Match local Orbit Glob behavior: patterns without `/` are treated as recursive. */
export function normalizeGlobPattern(pattern: string): string {
	const trimmed = pattern.trim();
	if (!trimmed) {
		return '**/*';
	}
	if (!trimmed.includes('/') && !trimmed.startsWith('**/')) {
		return `**/${trimmed}`;
	}
	return trimmed;
}

function globToRegExp(pattern: string): RegExp {
	let i = 0;
	let source = '^';
	while (i < pattern.length) {
		const ch = pattern[i];
		if (ch === '*' && pattern[i + 1] === '*') {
			if (pattern[i + 2] === '/') {
				source += '(?:.*/)?';
				i += 3;
			} else {
				source += '.*';
				i += 2;
			}
			continue;
		}
		if (ch === '*') {
			source += '[^/]*';
			i += 1;
			continue;
		}
		if (ch === '?') {
			source += '[^/]';
			i += 1;
			continue;
		}
		if ('+.^${}()|[]\\'.includes(ch)) {
			source += `\\${ch}`;
			i += 1;
			continue;
		}
		source += ch;
		i += 1;
	}
	source += '$';
	return new RegExp(source);
}

/**
 * Glob match against a full path and its basename.
 * Supports `*`, `**`, `?`, and simple `{a,b}` brace expansion.
 */
export function matchGlob(path: string, pattern: string): boolean {
	const normalizedPath = path.replace(/\\/g, '/');
	const name = normalizedPath.split('/').pop() ?? normalizedPath;
	const candidates = expandGlobBraces(normalizeGlobPattern(pattern));
	for (const candidate of candidates) {
		const re = globToRegExp(candidate);
		if (re.test(normalizedPath) || re.test(name)) {
			return true;
		}
		// Also try matching relative to a leading `/workspace` style root.
		const withoutRoot = normalizedPath.replace(/^\/+/, '');
		if (withoutRoot !== normalizedPath && (re.test(withoutRoot) || re.test(`/${withoutRoot}`))) {
			return true;
		}
	}
	return false;
}
