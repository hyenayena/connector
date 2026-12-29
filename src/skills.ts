import {listSkills, readSkill, type SkillSources} from './deps/md.js';

// The skills every model of yena shares: of the installed modules and of the md hub. A model reads them through
// a tool of yena's console.
export type {SkillSources};
export const SKILL_TOOL = 'skill';

export type Skills = {
	// One line for each skill, or undefined when there is none.
	list(): string | undefined;
	read(name: string, file?: string): string | undefined;
};

export const createSkills = (sources: SkillSources): Skills => ({
	list: () => {
		const lines = listSkills(sources).map(s => `- ${s.name}${s.description === '' ? '' : `: ${s.description}`}`);
		return lines.length === 0 ? undefined : lines.join('\n');
	},
	read: (name, file) => readSkill(sources, name, file),
});
