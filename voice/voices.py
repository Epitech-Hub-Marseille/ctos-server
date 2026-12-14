"""Voices made by mixing the style vectors that come with Kokoro. A request names one with {"voice": "..."}."""
from dataclasses import dataclass


@dataclass(frozen=True)
class Blend:
    #: How much of each Kokoro voice, adding up to 1.
    parts: dict[str, float]
    speed: float
    #: Which pronunciation rules read the text.
    language: str
    #: How far pitch and resonance are raised together. Raising the pitch alone sounds unnatural
    #: (Assmann et al., Interspeech 2006).
    semitones: float
    #: Seconds of silence between two sentences, and at a comma. Short ones suit a lively character.
    sentence_pause: float
    clause_pause: float


BLENDS = {
    # Monika, from Doki Doki Literature Club, speaking French. The game gives her no spoken voice, and this one
    # imitates nobody. ff_siwis is the only French voice and brings the accent, af_aoede a melody and af_kore
    # firmness. Chosen by ear among some forty blends and settings; it comes out around 210 Hz.
    "monika": Blend(
        {"ff_siwis": 0.55, "af_aoede": 0.17, "af_kore": 0.28},
        speed=1.12, language="fr-fr", semitones=1.9, sentence_pause=0.22, clause_pause=0.06,
    ),
}
