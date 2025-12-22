import handlebars from 'handlebars';

export const cryticTesterTemplate = handlebars.compile(`
from wake.testing import *
from wake.testing.fuzzing import FuzzTest, flow, invariant
from .target_functions import TargetFunctions

class TestCrytic(TargetFunctions):
    def pre_sequence(self):
        self.setup()

@chain.connect()
def test_recon_fuzz():
    TestCrytic().run(sequences_count=30, flows_count=100)
`);
