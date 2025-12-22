import handlebars from 'handlebars';

export const propertiesTemplate = handlebars.compile(`
from wake.testing import *
from wake.testing.fuzzing import *
from .setup import Setup

class Properties(Setup):
    @invariant()
    def check_invariants(self):
        # Example invariant:
        # assert self.complexVault.totalAssets() >= 0
        pass
`, { noEscape: true });
