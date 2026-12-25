import pytest

from skku_notice import school_rest


@pytest.fixture(autouse=True)
def isolated_school_rest(monkeypatch, tmp_path):
    """학교 호스트 쉼 상태는 시험마다 비우고 임시 파일에 쓴다."""
    monkeypatch.setattr(school_rest, "STATE_PATH", tmp_path / "school-rest.json")
    school_rest.reset()
    yield
    school_rest.reset()
