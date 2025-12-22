import handlebars from 'handlebars';

export const actorManagerTemplate = handlebars.compile(`
from typing import List, Optional
from wake.testing import *

class ActorManager:
    _actors: List[Account]
    _actor: Optional[Account]
    
    # Expected to be mixed in with a class having 'admin'
    
    def __init_actors__(self):
        self._actors = []
        self._actor = None

    @property
    def current_actor(self) -> Account:
        return self._get_actor()

    def _get_actor(self) -> Account:
        if not self._actor:
             # Fallback to admin if available in self (Setup/FuzzTest)
             if hasattr(self, 'admin') and self.admin:
                 return self.admin
             from wake.testing import default_chain
             return default_chain.accounts[0]
        return self._actor

    def _add_actor(self, actor: Account) -> None:
        if actor not in self._actors:
            self._actors.append(actor)
        if not self._actor:
            self._actor = actor

    def _switch_actor(self, entropy: int) -> None:
        if self._actors:
            self._actor = self._actors[entropy % len(self._actors)]
`);
