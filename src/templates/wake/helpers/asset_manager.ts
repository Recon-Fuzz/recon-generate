import handlebars from 'handlebars';

export const assetManagerTemplate = handlebars.compile(`
from typing import List, Optional
from wake.testing import *
from pytypes.recon.MockERC20 import MockERC20

class AssetManager:
    _assets: List[Address]
    _asset: Optional[Address]

    def __init_assets__(self):
        self._assets = []
        self._asset = None

    def _get_asset(self) -> Address:
        if self._asset:
            return self._asset
        if self._assets:
            return self._assets[0]
        return Address(0)

    def _new_asset(self, decimals: int) -> Address:
        # Assuming admin is available via self.admin
        if not hasattr(self, 'admin'):
             from wake.testing import default_chain
             admin = default_chain.accounts[0]
        else:
             admin = self.admin

        token = MockERC20.deploy("Test Token", "TST", decimals, from_=admin)
        self._assets.append(token.address)
        self._asset = token.address
        return token.address

    def _switch_asset(self, entropy: int) -> None:
        if self._assets:
            self._asset = self._assets[entropy % len(self._assets)]
`);
