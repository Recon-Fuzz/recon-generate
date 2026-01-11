import handlebars from 'handlebars';
import { registerWakeHelpers } from '../handlebars_helpers';

registerWakeHelpers(handlebars);

export const contractTargetsTemplate = handlebars.compile(`
from typing import List, Optional, Union
from wake.testing import *
from wake.testing.fuzzing import *
from {{contract.module}} import {{contract.name}}
from ..properties import Properties

class {{pascal contract.name}}Targets(Properties):
    # Assumes self.{{instanceName contract.name}} is available from Setup

{{#each flows}}
{{flowDefinition this}}
{{/each}}
`, { noEscape: true });
