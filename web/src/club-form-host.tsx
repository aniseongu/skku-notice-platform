import type { AppController } from './app-controller';
import { ClubSubmitSheet } from './club-submit-form';

/** 열려 있으면 모집 공고 올리기·고치기 창. */
export function ClubFormHost({ app }: { app: AppController }) {
  if (!app.clubFormOpen) return null;
  return <Form app={app} />;
}

function Form({ app }: { app: AppController }) {
  return <ClubSubmitSheet key={app.clubEditing?.ref ?? ''} backRef={app.clubFormBack} names={app.clubNames} own={app.clubOwn} editing={app.clubEditing}
    onSubmit={(form, hasPhotos) => app.clubEditing ? app.submitClubEdit(app.clubEditing, form, hasPhotos) : app.submitClub(form, hasPhotos)}
    onOfficial={(id, form, hasPhotos) => app.submitOfficialClub(id, form, hasPhotos)} onLoadLast={(id) => app.loadLastClubPost(id)}
    onPhotos={(id, photos, alive) => app.uploadClubPhotos(id, photos, alive)} onDone={() => app.finishClubForm(true)} onClose={() => app.finishClubForm(false)} />;
}
