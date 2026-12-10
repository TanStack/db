import { registerReloadWriterWaitRecording } from '../../db-sqlite-persistence-core/tests/reload-writer-wait-recording'
import { receiveReloadObservation } from './reload-class-electron-driver'

registerReloadWriterWaitRecording(receiveReloadObservation)
