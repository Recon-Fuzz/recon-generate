import handlebars from 'handlebars';

export const beforeAfterTemplate = handlebars.compile(`
from wake.testing import *
from wake.testing.fuzzing import *
from .setup import Setup
from dataclasses import dataclass

@dataclass
class Vars:
    # Example ghost variables for tracking state
    # total_assets: int = 0
    pass

class BeforeAfter(Setup):
    _before: Vars
    _after: Vars

    def pre_flow(self, flow: Callable) -> None:
        # Called before each flow
        # self._before = Vars(total_assets=self.complexVault.totalAssets())
        pass

    def post_flow(self, flow: Callable) -> None:
        # Called after each flow
        # self._after = Vars(total_assets=self.complexVault.totalAssets())
        pass
`, { noEscape: true });
