import {File, ReadStyle} from 'node-taglib-sharp';

export function writeAudioTags(filePath, format, {title, artists, album, track}) {
  const audio = File.createFromPath(filePath, `taglib/${format}`, ReadStyle.None);
  try {
    audio.tag.title = title;
    if (artists.length) audio.tag.performers = artists;
    if (album) audio.tag.album = album;
    if (Number.isSafeInteger(track) && track > 0) audio.tag.track = track;
    audio.save();
  } finally {
    audio.dispose();
  }
}
