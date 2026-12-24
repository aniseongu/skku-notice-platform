import { useState } from 'react';
import type { AppController } from './app-controller';
import { ClubSubmitSheet } from './club-submit-form';

/** 열려 있으면 모집 공고 올리기·고치기 창. */
export function ClubFormHost({ app }: { app: AppController }) {
  if (!app.clubFormOpen) return null;
  return <Form app={app} />;
}

/** PC에서 열 때 눌렀던 단추. 창을 그 근처에 둔다. 휴대폰이거나 단추를 알 수 없으면 아래(가운데) 창이다. */
function pressedButton() {
  const active = document.activeElement;
  return window.matchMedia('(min-width: 720px)').matches && active instanceof HTMLButtonElement ? { current: active } : undefined;
}

function Form({ app }: { app: AppController }) {
  const [trigger] = useState(pressedButton);
  return <ClubSubmitSheet key={app.clubEditing?.ref ?? ''} trigger={trigger} names={app.clubNames} own={app.clubOwn} editing={app.clubEditing}
    onSubmit={(form, hasPhotos) => app.clubEditing ? app.submitClubEdit(app.clubEditing, form, hasPhotos) : app.submitClub(form, hasPhotos)}
    onOfficial={(id, form, hasPhotos) => app.submitOfficialClub(id, form, hasPhotos)} onLoadLast={(id) => app.loadLastClubPost(id)}
    onPhotos={(id, photos, alive) => app.uploadClubPhotos(id, photos, alive)} onDone={() => app.finishClubForm(true)} onClose={() => app.finishClubForm(false)} />;
}
