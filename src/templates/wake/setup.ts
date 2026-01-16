import handlebars from 'handlebars';
import { registerWakeHelpers } from './handlebars_helpers';

registerWakeHelpers(handlebars);

export const setupTemplate = handlebars.compile(`
from typing import List, Optional, Union
from .helpers.actor_manager import ActorManager
from .helpers.asset_manager import AssetManager
from .helpers.utils import Utils
from wake.testing import *
from wake.testing.fuzzing import FuzzTest
# Import contracts for setup
{{#each contracts}}
from {{module}} import {{name}}
{{/each}}

class Setup(FuzzTest, ActorManager, AssetManager, Utils):
    admin: Account
    # Contracts
    {{#each contracts}}
    {{instanceName name}}: {{name}}
    {{/each}}

    def setup(self):
        self.admin = default_chain.accounts[0]
        self.__init_actors__() 
        self.__init_assets__()
        
        self._add_actor(self.admin) 
        # Add a few more actors for better fuzzing coverage
        for i in range(1, 5):
            self._add_actor(default_chain.accounts[i])
        
        # Deploy contracts
        {{#each contracts}}
        # Deploy {{name}}
        # Args: {{#each deploy_args}}{{name}}: {{type}}, {{/each}}
        self.{{instanceName name}} = {{name}}.deploy(
            {{#each deploy_args}}{{name}}={{pythonDefault type}}, {{/each}}
            from_=self.admin
        )
        {{/each}}
`, { noEscape: true });
