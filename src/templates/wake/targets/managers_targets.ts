import handlebars from 'handlebars';

export const managersTargetsTemplate = handlebars.compile(`
from typing import List, Optional, Union
from wake.testing import *
from wake.testing.fuzzing import *
from ..properties import Properties

class ManagersTargets(Properties):
    @flow()
    def flow_switch_actor(self, entropy: uint256) -> None:
        self._switch_actor(entropy)

    @flow()
    def flow_switch_asset(self, entropy: uint256) -> None:
        self._switch_asset(entropy)
        
    @flow()
    def flow_add_new_asset(self, decimals: uint8) -> None:
        self._new_asset(decimals)
`);
