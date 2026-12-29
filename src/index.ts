import type {ModulePlugin} from '../../../src/api.js';

/** The connector has no commands: the modules of the models use it through public.ts. */
const plugin: ModulePlugin = () => [];

export default plugin;
