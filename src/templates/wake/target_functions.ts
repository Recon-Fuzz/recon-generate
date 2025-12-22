import handlebars from 'handlebars';
import { registerWakeHelpers } from './handlebars_helpers';

registerWakeHelpers(handlebars);

export const targetFunctionsTemplate = handlebars.compile(`
# imports
{{#each contracts}}
from .targets.{{snake name}}_targets import {{pascal name}}Targets
{{/each}}
from .targets.managers_targets import ManagersTargets

class TargetFunctions(
    ManagersTargets,
    {{#each contracts}}
    {{pascal name}}Targets,
    {{/each}}
):
    pass
`);
